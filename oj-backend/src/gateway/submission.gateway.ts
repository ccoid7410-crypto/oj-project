import {
  OnGatewayConnection,
  OnGatewayInit,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import Redis from 'ioredis';
import { PrismaService } from '../prisma/prisma.service';
import { SUBMISSION_UPDATES_CHANNEL } from '../common/realtime.constants';
import { isJudgeVerdict } from '../judge/judge-protocol';
import type { JwtPayload } from '../auth/jwt.strategy';
import {
  requireJwtSecret,
  resolveCorsOrigins,
} from '../common/security-config';

// 데코레이터 인자는 모듈 로드 시점에 평가되므로 DI(ConfigService)가 아니라 process.env를 직접 읽는다.
// (docker-compose의 env_file/environment는 Node 프로세스 시작 전에 이미 주입돼 있어 문제 없다)
function gatewayCorsOrigin(
  origin: string | undefined,
  callback: (error: Error | null, allow?: boolean) => void,
) {
  // Origin이 없는 비브라우저 클라이언트는 JWT 인증이 별도로 필수이므로 허용한다.
  if (!origin) return callback(null, true);
  try {
    const allowed = resolveCorsOrigins(
      process.env.CORS_ORIGIN,
      process.env.NODE_ENV === 'production',
    );
    callback(null, allowed.includes(origin));
  } catch (error) {
    callback(error instanceof Error ? error : new Error('CORS 설정 오류'));
  }
}

// 소켓에 인증된 사용자 정보를 붙여둔다(핸드셰이크에서 검증한 값).
interface SocketAuth {
  userId: string;
  role: string;
  ver: number;
}

interface AuthedSocket extends Socket {
  data: SocketAuth;
}

/**
 * 채점 실시간 업데이트 WebSocket.
 *
 * 보안: 연결 시점에 반드시 JWT 핸드셰이크를 통과해야 한다.
 *  - 클라이언트는 socket.io handshake의 auth.token(또는 Authorization 헤더)으로 JWT를 보낸다.
 *  - 토큰이 없거나 위조/만료됐거나 계정이 정지됐으면 연결을 즉시 끊는다.
 *  - join(submissionId)은 "그 제출이 내 것이거나 내가 관리자일 때만" 허용한다.
 *    (예전엔 아무나 임의의 submissionId room에 들어가 남의 채점 결과/에러 메시지를 훔쳐볼 수 있었다)
 */
@WebSocketGateway({ cors: { origin: gatewayCorsOrigin, credentials: true } })
export class SubmissionGateway implements OnGatewayInit, OnGatewayConnection {
  private readonly logger = new Logger(SubmissionGateway.name);

  @WebSocketServer()
  server: Server;

  constructor(
    private readonly config: ConfigService,
    private readonly jwt: JwtService,
    private readonly prisma: PrismaService,
  ) {}

  afterInit() {
    // 인증 핸드셰이크: 연결이 "수립되기 전"에 미들웨어에서 JWT를 검증한다.
    // 이렇게 해야 handleConnection이 실행될 시점엔 이미 인증이 끝나 있어서,
    // 클라이언트가 연결 직후 보내는 join 이벤트가 유실되는 레이스가 없다.
    this.server.use((client, next) => {
      void this.authenticate(client)
        .then((auth) => {
          if (!auth) {
            next(new Error('unauthorized'));
            return;
          }
          (client as AuthedSocket).data = auth;
          next();
        })
        .catch((error: unknown) => {
          next(error instanceof Error ? error : new Error('unauthorized'));
        });
    });

    const subscriber = new Redis({
      host: this.config.get<string>('REDIS_HOST', 'localhost'),
      port: this.config.get<number>('REDIS_PORT', 6379),
    });
    void subscriber.subscribe(SUBMISSION_UPDATES_CHANNEL, (err) => {
      if (err) this.logger.error(`Redis 구독 실패: ${err.message}`);
    });
    subscriber.on('message', (_channel, message) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(message);
      } catch {
        this.logger.warn('채널에서 JSON이 아닌 메시지를 받아 버렸습니다.');
        return;
      }
      // 파싱된 값을 검증 없이 그대로 room 이름으로 쓰면, 이 채널에 쓸 수 있는 누구든
      // 임의의 room에 임의의 내용을 브로드캐스트할 수 있다. 발행자를 API 하나로 좁힌 뒤에도
      // 방어적으로 형태를 확인한다(구독 측이 마지막 방어선이다).
      const payload = this.parseUpdate(parsed);
      if (!payload) {
        this.logger.warn('형식이 맞지 않는 채점 업데이트를 무시했습니다.');
        return;
      }
      this.server.to(payload.submissionId).emit('submission-update', payload);
    });
  }

  /** 신뢰할 수 있는 형태일 때만 통과시킨다. 모르는 필드는 버린다. */
  private parseUpdate(
    value: unknown,
  ): { submissionId: string; status: string } | null {
    if (!value || typeof value !== 'object') return null;
    const raw = value as Record<string, unknown>;
    if (typeof raw.submissionId !== 'string' || !raw.submissionId) return null;
    // 'JUDGING'은 최종 판정이 아니라 진행 상태라 JudgeVerdict에 없다.
    if (raw.status !== 'JUDGING' && !isJudgeVerdict(raw.status)) return null;

    const payload: Record<string, unknown> = {
      submissionId: raw.submissionId,
      status: raw.status,
    };
    if (typeof raw.runtimeMs === 'number') payload.runtimeMs = raw.runtimeMs;
    if (typeof raw.memoryKb === 'number') payload.memoryKb = raw.memoryKb;
    if (typeof raw.errorMessage === 'string')
      payload.errorMessage = raw.errorMessage;
    return payload as { submissionId: string; status: string };
  }

  /** 소켓 핸드셰이크에서 JWT를 꺼내 검증한다. 실패하면 null. */
  private async authenticate(client: Socket): Promise<SocketAuth | null> {
    const raw =
      (client.handshake.auth && (client.handshake.auth.token as string)) ||
      client.handshake.headers.authorization;
    if (!raw) return null;
    const token = raw.startsWith('Bearer ') ? raw.slice(7) : raw;
    try {
      const payload = this.jwt.verify<JwtPayload>(token, {
        secret: requireJwtSecret(this.config),
        algorithms: ['HS256'],
      });
      // 발급 이후 계정이 정지됐을 수 있으니 DB로 최신 상태 확인(HTTP JwtStrategy와 동일한 방침).
      const user = await this.prisma.user.findUnique({
        where: { id: payload.sub },
        select: {
          banned: true,
          role: true,
          emailVerified: true,
          mustChangePassword: true,
          authVersion: true,
        },
      });
      if (
        !user ||
        user.banned ||
        !user.emailVerified ||
        user.mustChangePassword ||
        payload.ver !== user.authVersion
      )
        return null;
      return { userId: payload.sub, role: user.role, ver: user.authVersion };
    } catch {
      return null;
    }
  }

  // 미들웨어에서 이미 인증을 마친 뒤에만 도달하므로, 여기서는 리스너를 동기적으로 붙인다.
  handleConnection(client: Socket) {
    const auth = (client as AuthedSocket).data;

    client.on('join', (submissionId: string) => {
      if (typeof submissionId !== 'string' || !submissionId) return;
      void this.canAccessSubmission(auth, submissionId)
        .then((allowed) => {
          if (allowed === 'revoked') {
            // 연결 이후 정지·비밀번호 변경·탈퇴된 계정은 세션을 끊는다.
            client.disconnect(true);
            return;
          }
          if (!allowed) {
            client.emit('forbidden', { submissionId });
            return;
          }
          void client.join(submissionId);
        })
        .catch((error: unknown) => {
          this.logger.warn(`제출 room 권한 확인 실패: ${String(error)}`);
        });
    });

    // 소켓 하나가 앱 전체 수명 동안 재사용되며 여러 제출 페이지를 옮겨다니므로, 클라이언트가
    // 떠난 room은 명시적으로 나가야 한다(안 그러면 room 멤버십이 계속 쌓여서 오래 켜둔
    // 서버일수록 소켓 어댑터 메모리를 갉아먹는다).
    client.on('leave', (submissionId: string) => {
      if (typeof submissionId === 'string') void client.leave(submissionId);
    });
  }

  /**
   * 이 제출을 실시간 구독할 자격이 있는가: 본인 제출이거나 관리자면 허용.
   * 핸드셰이크 때 확인한 계정 상태는 연결 내내 유지되므로, join마다 DB로 다시 확인한다
   * (HTTP JwtStrategy가 요청마다 확인하는 것과 같은 방침). role도 최신 값으로 판단한다.
   */
  private async canAccessSubmission(
    auth: SocketAuth,
    submissionId: string,
  ): Promise<boolean | 'revoked'> {
    const user = await this.prisma.user.findUnique({
      where: { id: auth.userId },
      select: {
        banned: true,
        role: true,
        emailVerified: true,
        mustChangePassword: true,
        authVersion: true,
      },
    });
    if (
      !user ||
      user.banned ||
      !user.emailVerified ||
      user.mustChangePassword ||
      user.authVersion !== auth.ver
    ) {
      return 'revoked';
    }
    if (user.role === 'ADMIN') return true;
    const submission = await this.prisma.submission.findUnique({
      where: { id: submissionId },
      select: { userId: true },
    });
    return !!submission && submission.userId === auth.userId;
  }
}
