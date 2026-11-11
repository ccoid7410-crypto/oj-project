import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { PrismaService } from '../prisma/prisma.service';
import { CreateSubmissionDto } from './dto/create-submission.dto';
import { JUDGE_QUEUE, JudgeJobData } from '../judge/judge.constants';
import { QueuePriorityService } from '../judge/queue-priority.service';
import { Language } from '@prisma/client';

@Injectable()
export class SubmissionsService {
  constructor(
    private readonly prisma: PrismaService,
    @InjectQueue(JUDGE_QUEUE) private readonly judgeQueue: Queue<JudgeJobData>,
    private readonly queuePriority: QueuePriorityService,
  ) {}

  async create(userId: string, userRole: string, dto: CreateSubmissionDto) {
    const problem = await this.prisma.problem.findUnique({
      where: { id: dto.problemId },
    });
    if (!problem) throw new NotFoundException('문제를 찾을 수 없습니다.');

    // 공개되지 않은 문제는 작성자/어드민만 제출(테스트) 가능
    if (
      problem.status !== 'PUBLISHED' &&
      problem.authorId !== userId &&
      userRole !== 'ADMIN'
    ) {
      throw new ForbiddenException('아직 공개되지 않은 문제입니다.');
    }
    if (
      problem.tags.includes('test') &&
      problem.authorId !== userId &&
      userRole !== 'ADMIN'
    ) {
      throw new NotFoundException('문제를 찾을 수 없습니다.');
    }

    // 대회 전용 문제는 종료 후 공개 설정이 적용된 경우를 제외하면 반드시 유효한 대회 문맥으로만 제출한다.
    if (
      problem.contestOnly &&
      !dto.contestId &&
      problem.authorId !== userId &&
      userRole !== 'ADMIN'
    ) {
      const publiclyVisible = await this.prisma.problem.count({
        where: {
          id: problem.id,
          contestProblems: {
            some: {
              contest: {
                endsAt: { lt: new Date() },
                problemsVisibleAfterEnd: true,
              },
            },
          },
        },
      });
      if (!publiclyVisible)
        throw new ForbiddenException(
          '대회 전용 문제는 대회 페이지에서만 제출할 수 있습니다.',
        );
    }

    // 문제별 허용 언어 제한 (비어 있으면 전체 허용)
    if (
      problem.allowedLanguages.length > 0 &&
      !problem.allowedLanguages.includes(dto.language)
    ) {
      throw new BadRequestException(
        `이 문제는 다음 언어로만 제출할 수 있습니다: ${problem.allowedLanguages.join(', ')}`,
      );
    }

    // 대회 문제 제출인 경우: 진행 중이고 참가자여야 함
    let contestId: string | null = null;
    if (dto.contestId) {
      const cp = await this.prisma.contestProblem.findUnique({
        where: {
          contestId_problemId: {
            contestId: dto.contestId,
            problemId: dto.problemId,
          },
        },
        include: { contest: true },
      });
      if (!cp)
        throw new BadRequestException('해당 대회에 포함된 문제가 아닙니다.');
      const now = new Date();
      if (now < cp.contest.startsAt || now > cp.contest.endsAt) {
        throw new BadRequestException('대회 진행 시간이 아닙니다.');
      }
      const joined = await this.prisma.contestParticipant.findUnique({
        where: { contestId_userId: { contestId: dto.contestId, userId } },
      });
      if (!joined && userRole !== 'ADMIN')
        throw new ForbiddenException('대회에 참가하지 않았습니다.');
      contestId = dto.contestId;
    }

    const submission = await this.prisma.submission.create({
      data: {
        userId,
        problemId: dto.problemId,
        contestId,
        language: Language[dto.language],
        sourceCode: dto.sourceCode,
        status: 'PENDING',
      },
    });

    // 동아리 학번 명단에 있는 사용자는 큐에서 10개 처리 시 6:4 비율로 조금 더 우선 처리된다
    // (QueuePriorityService의 Stride Scheduling; 완전한 선점이 아니라 장기 비율 배분).
    const priority = await this.queuePriority.nextPriority(userId);

    await this.judgeQueue.add(
      'judge',
      { submissionId: submission.id },
      {
        attempts: 1, // 채점은 재시도하면 부작용(중복 실행)이 있어서 기본 1회. 실패 시 INTERNAL_ERROR로 마킹
        removeOnComplete: 1000,
        removeOnFail: 1000,
        priority,
      },
    );

    return submission;
  }

  async findById(id: string, requesterId: string, requesterRole: string) {
    const submission = await this.prisma.submission.findUnique({
      where: { id },
      include: {
        testResults: {
          // 테스트케이스별 stdout은 관리자에게만 내려준다. stdin을 그대로 출력하는 코드를 제출하면
          // 히든 테스트케이스 입력이 통째로 새어 나가기 때문이다(프론트도 이 값을 쓰지 않는다).
          omit: { output: requesterRole !== 'ADMIN' },
          include: { testCase: { select: { isSample: true, order: true } } },
        },
      },
    });
    if (!submission)
      throw new NotFoundException('제출 내역을 찾을 수 없습니다.');
    // 본인 제출이 아니면(관리자 제외) 소스코드 등 상세 내용을 볼 수 없다.
    if (submission.userId !== requesterId && requesterRole !== 'ADMIN') {
      throw new ForbiddenException('이 제출을 조회할 권한이 없습니다.');
    }
    return submission;
  }

  /**
   * 본인 제출 목록.
   *
   * 전체 피드(findAll)와 달리 공개 여부로 거르지 않는다 - 자기가 작성 중인 비공개 문제나
   * 대회 전용 문제에 낸 제출도 본인은 볼 수 있어야 하기 때문이다.
   * 문제 정보를 같이 내려주지 않으면 목록에서 "어느 문제였는지"를 알 수 없어 함께 포함한다.
   */
  async findByUser(userId: string, limit = 100) {
    const capped = Math.min(Math.max(limit, 1), 200);
    return this.prisma.submission.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      take: capped,
      select: {
        id: true,
        problemId: true,
        language: true,
        status: true,
        runtimeMs: true,
        memoryKb: true,
        score: true,
        createdAt: true,
        isVerification: true,
        problem: {
          select: {
            title: true,
            slug: true,
            displayId: true,
            problemType: true,
            maxScore: true,
            isPractice: true,
          },
        },
      },
    });
  }

  /** 전체 사용자의 최근 제출 현황(채점 현황 피드). 소스코드는 여기서 절대 내려주지 않는다. */
  async findAll(limit = 50) {
    const capped = Math.min(Math.max(limit, 1), 100);
    return this.prisma.submission.findMany({
      where: {
        isVerification: false,
        problem: {
          status: 'PUBLISHED',
          NOT: { tags: { has: 'test' } },
          OR: [
            { contestOnly: false },
            {
              contestOnly: true,
              contestProblems: {
                some: {
                  contest: {
                    endsAt: { lt: new Date() },
                    problemsVisibleAfterEnd: true,
                  },
                },
              },
            },
          ],
        },
      },
      orderBy: { createdAt: 'desc' },
      take: capped,
      select: {
        id: true,
        problemId: true,
        language: true,
        status: true,
        runtimeMs: true,
        memoryKb: true,
        score: true,
        createdAt: true,
        user: { select: { username: true } },
        problem: {
          select: {
            title: true,
            slug: true,
            displayId: true,
            problemType: true,
            maxScore: true,
          },
        },
      },
    });
  }
}
