import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { execFile } from 'child_process';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';
import {
  DockerSandboxService,
  type RunResult,
} from './sandbox/docker-sandbox.service';
import { JudgeStatus, outputsMatch, worseStatus } from './judge-status.util';
import type {
  JudgeLease,
  JudgeResult,
  JudgeTestResult,
} from './judge-protocol';

function shQuote(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

const execFileAsync = promisify(execFile);

const COMPILE_TIMEOUT_MS = 10_000;
const COMPILE_MEMORY_LIMIT_MB = 512;

// 인터랙터는 사용자 코드와 별도 컨테이너에서 돈다. 사용자 프로그램보다 먼저 끊기지 않게
// 시간 제한에 여유를 주고, 셸 스크립트 하나라 메모리는 작게 잡는다.
const INTERACTOR_IMAGE = 'busybox:1.36';
const INTERACTOR_GRACE_MS = 1_000;
const INTERACTOR_MEMORY_LIMIT_MB = 64;

/**
 * 인터랙터 스크립트. /judge(입력·정답)는 이 컨테이너에만 마운트된다.
 * FIFO를 여는 순서(j2u 쓰기 → u2j 읽기)는 사용자 쪽 리다이렉션 순서(j2u 읽기 → u2j 쓰기)와
 * 같아야 서로 open()에서 막히지 않는다.
 * 종료 코드: 0 정답, 42 오답, 43 사용자 프로그램이 중간에 응답을 끊음.
 */
const INTERACTOR_SCRIPT = [
  '#!/bin/sh',
  'exec 3>/pipes/j2u',
  'exec 4</pipes/u2j',
  'exec 5</judge/input.txt',
  'exec 6</judge/expected.txt',
  'while IFS= read -r prompt <&5 || [ -n "$prompt" ]; do',
  '  if ! IFS= read -r expected <&6; then exit 42; fi',
  '  printf "%s\\n" "$prompt" >&3 || exit 43',
  '  if ! IFS= read -r actual <&4; then exit 43; fi',
  '  printf "%s\\n" "$actual"',
  '  actual_trimmed=$(printf "%s" "$actual" | sed "s/[[:space:]]*$//")',
  '  expected_trimmed=$(printf "%s" "$expected" | sed "s/[[:space:]]*$//")',
  '  if [ "$actual_trimmed" != "$expected_trimmed" ]; then exit 42; fi',
  'done',
  'exec 3>&-',
  'if IFS= read -r extra <&4; then exit 42; fi',
  'exit 0',
  '',
].join('\n');

function numericScore(
  mode: JudgeLease['scoringMode'],
  expected: string,
  actual: string,
): number | null {
  const target = Number(expected.trim().split(/\s+/)[0]);
  const value = Number(actual.trim().split(/\s+/)[0]);
  if (!Number.isFinite(target) || !Number.isFinite(value)) return null;

  if (mode === 'MAXIMIZE') {
    if (target === 0) return value >= 0 ? 1 : 0;
    return Math.max(0, Math.min(1, value / target));
  }
  if (mode === 'MINIMIZE') {
    if (value <= 0) return null;
    if (target === 0) return value === 0 ? 1 : 0;
    return Math.max(0, Math.min(1, target / value));
  }

  const scale = Math.max(Math.abs(target), 1e-9);
  return Math.max(0, Math.min(1, 1 - Math.abs(value - target) / scale));
}

/**
 * runImage/compileImage는 DB(judge_config)에서 관리자가 바꿀 수 있는 값이라,
 * 채점 VM 입장에서는 "신뢰 경계 바깥에서 온 문자열"이다. API나 인터체인저가 털렸을 때
 * 채점 VM이 임의의 레지스트리 이미지를 pull/run하는 걸 막기 위해 여기서 한 번 더 거른다.
 */
const DEFAULT_ALLOWED_IMAGE_PREFIXES = [
  'gcc:',
  'python:',
  'eclipse-temurin:',
  'node:',
  'golang:',
  'busybox:',
  'mono:',
  'tmvdl/kotlin:',
  'swift:',
  'ruby:',
  'rust:',
  'php:',
  'nickblah/lua:',
  'perl:',
  'haskell:',
  'r-base:',
  'dart:',
  'bash:',
  'julia:',
  'nimlang/nim:',
  'crystallang/crystal:',
  'freepascal/fpc:',
];

/**
 * 채점 실행기. **DB도 Redis도 건드리지 않는다.**
 *
 * 입력은 자족적인 JudgeLease 하나이고 출력은 JudgeResult 하나다. 이 클래스가 채점 VM에
 * 남는 유일한 도메인 로직이며, 격리의 핵심은 "여기서 밖으로 나가는 경로가 없다"는 점이다.
 */
@Injectable()
export class JudgeRunnerService {
  private readonly logger = new Logger(JudgeRunnerService.name);
  private readonly allowedImagePrefixes: string[];

  constructor(
    private readonly sandbox: DockerSandboxService,
    private readonly config: ConfigService,
  ) {
    const raw = this.config
      .get<string>('JUDGE_ALLOWED_IMAGE_PREFIXES', '')
      .trim();
    this.allowedImagePrefixes = raw
      ? raw
          .split(',')
          .map((p) => p.trim())
          .filter(Boolean)
      : DEFAULT_ALLOWED_IMAGE_PREFIXES;
  }

  private assertImageAllowed(image: string): void {
    if (!this.allowedImagePrefixes.some((prefix) => image.startsWith(prefix))) {
      throw new Error(`허용되지 않은 채점 이미지입니다: ${image}`);
    }
  }

  async run(lease: JudgeLease): Promise<JudgeResult> {
    const { submissionId, leaseId, runnerConfig } = lease;

    // Docker-outside-of-Docker: 형제 컨테이너에 넘길 바인드 소스는 "도커 데몬이 이해하는 호스트 경로"라야 한다.
    // 그래서 파일은 컨테이너 경로(JUDGE_TMP_DIR)에 쓰되, 바인드 소스는 호스트 경로(HOST_JUDGE_TMP_DIR)로 계산한다.
    const tmpBase = this.config.get<string>('JUDGE_TMP_DIR', os.tmpdir());
    const hostTmpBase = this.config.get<string>('HOST_JUDGE_TMP_DIR', tmpBase);
    const boxDir = await fs.mkdtemp(
      path.join(tmpBase, `judge-${submissionId}-`),
    );
    const hostBoxDir = this.hostPathOf(hostTmpBase, boxDir);
    // 테스트케이스 입력은 /box가 아닌 별도 디렉터리에 쓴다. 컴파일 단계에서는 /box가 쓰기 가능하고,
    // Nim(staticExec)·Haskell(TemplateHaskell)·Crystal(매크로)이나 문제별 컴파일 옵션(-wrapper 등)으로
    // 사용자 코드가 컴파일 중에 돌 수 있다. 그때 /box/input.txt를 심볼릭 링크로 바꿔 두면, 이후 root인
    // 채점기가 입력을 쓰면서 링크를 따라가 채점기 컨테이너의 임의 파일을 덮어쓰게 된다.
    // 이 디렉터리는 어떤 컨테이너에도 쓰기 가능하게 마운트하지 않는다.
    let inputDir: string | null = null;

    try {
      this.assertImageAllowed(runnerConfig.runImage);
      if (runnerConfig.compileCmd)
        this.assertImageAllowed(runnerConfig.compileImage!);

      await fs.writeFile(
        path.join(boxDir, runnerConfig.fileName),
        lease.sourceCode,
        'utf-8',
      );
      await fs.chmod(boxDir, 0o777); // 컨테이너 내부 nobody 유저가 쓸 수 있도록

      // 1) 컴파일 단계 (필요한 언어만)
      if (runnerConfig.compileCmd) {
        const compileResult = await this.sandbox.run({
          image: runnerConfig.compileImage!,
          cmd: runnerConfig.compileCmd,
          binds: [`${hostBoxDir}:/box`],
          timeoutMs: COMPILE_TIMEOUT_MS,
          memoryLimitMb: COMPILE_MEMORY_LIMIT_MB,
        });
        if (
          compileResult.timedOut ||
          compileResult.outputLimitExceeded ||
          compileResult.exitCode !== 0
        ) {
          return {
            leaseId,
            submissionId,
            status: 'COMPILE_ERROR',
            errorMessage: compileResult.outputLimitExceeded
              ? '컴파일 출력이 허용 한도를 초과했습니다.'
              : compileResult.stderr.slice(0, 4000) || '컴파일 실패',
            testResults: [],
          };
        }
      }

      // 2) 테스트케이스 실행
      let finalStatus: JudgeStatus = 'ACCEPTED';
      let maxRuntimeMs = 0;
      let totalScore = 0;
      const testResults: JudgeTestResult[] = [];

      for (const tc of lease.testCases) {
        const runCmdLine = runnerConfig.runCmd.map(shQuote).join(' ');
        let result: RunResult;
        let interactor: RunResult | null = null;
        if (lease.problemType === 'INTERACTIVE') {
          ({ user: result, interactor } = await this.runInteractive({
            submissionId,
            tmpBase,
            hostTmpBase,
            hostBoxDir,
            runImage: runnerConfig.runImage,
            runCmdLine,
            input: tc.input,
            expected: tc.output,
            timeLimitMs: lease.timeLimitMs,
            memoryLimitMb: lease.memoryLimitMb,
          }));
        } else {
          // stdin은 도커 attach 소켓으로 스트리밍하지 않고 파일로 써서 셸 리다이렉션으로 넘긴다.
          // (Windows의 named pipe 기반 도커 데몬에서 attach stdin 하이재킹이 불안정했음)
          if (!inputDir) {
            inputDir = await fs.mkdtemp(
              path.join(tmpBase, `judge-${submissionId}-in-`),
            );
            // mkdtemp는 0700이라 컨테이너 안의 nobody가 읽지 못한다(파일 자체는 0644).
            await fs.chmod(inputDir, 0o755);
          }
          await fs.writeFile(
            path.join(inputDir, 'input.txt'),
            tc.input,
            'utf-8',
          );
          result = await this.sandbox.run({
            image: runnerConfig.runImage,
            cmd: ['/bin/sh', '-c', `${runCmdLine} < /input/input.txt`],
            // 실행 단계에는 읽기 전용으로 마운트한다. 사용자 코드가 /box에 대용량 파일을 써서
            // 호스트 디스크를 고갈시키는 걸 막고, 쓰기는 64MB tmpfs만 허용한다.
            binds: [
              `${hostBoxDir}:/box:ro`,
              `${this.hostPathOf(hostTmpBase, inputDir)}:/input:ro`,
            ],
            timeoutMs: lease.timeLimitMs,
            memoryLimitMb: lease.memoryLimitMb,
          });
        }

        maxRuntimeMs = Math.max(maxRuntimeMs, result.runtimeMs);

        let status: JudgeStatus;
        if (result.outputLimitExceeded || interactor?.outputLimitExceeded) {
          status = 'RUNTIME_ERROR';
        } else if (interactor?.exitCode === 42) {
          // 오답이 확정된 뒤 사용자 프로그램이 계속 돌다 시간 초과가 나도 오답으로 본다.
          status = 'WRONG_ANSWER';
        } else if (result.timedOut || interactor?.timedOut) {
          status = 'TIME_LIMIT_EXCEEDED';
        } else if (result.exitCode !== 0) {
          status = 'RUNTIME_ERROR';
        } else if (interactor && interactor.exitCode !== 0) {
          status = 'RUNTIME_ERROR';
        } else if (
          lease.problemType === 'STANDARD' &&
          !outputsMatch(tc.output, result.stdout)
        ) {
          status = 'WRONG_ANSWER';
        } else {
          status = 'ACCEPTED';
        }

        let score: number | undefined;
        if (status === 'ACCEPTED' && lease.problemType === 'SCORING') {
          const quality = numericScore(
            lease.scoringMode,
            tc.output,
            result.stdout,
          );
          if (quality == null) {
            status = 'WRONG_ANSWER';
          } else {
            score =
              (lease.maxScore / Math.max(lease.testCases.length, 1)) * quality;
            totalScore += score;
          }
        }

        testResults.push({
          testCaseId: tc.id,
          status,
          runtimeMs: result.runtimeMs,
          ...(score !== undefined ? { score } : {}),
          // 인터랙티브는 인터랙터가 사용자 응답을 그대로 옮겨 적은 기록을 남긴다.
          output: (interactor ?? result).stdout.slice(0, 2000),
        });

        finalStatus = worseStatus(finalStatus, status);

        // 채점 관례: 첫 실패 테스트케이스에서 조기 종료
        if (status !== 'ACCEPTED') break;
      }

      return {
        leaseId,
        submissionId,
        status: finalStatus,
        runtimeMs: maxRuntimeMs,
        ...(lease.problemType === 'SCORING'
          ? { score: Math.round(totalScore * 10000) / 10000 }
          : {}),
        testResults,
      };
    } catch (err) {
      this.logger.error(
        `채점 중 예외 발생 (submission=${submissionId}): ${err}`,
      );
      return {
        leaseId,
        submissionId,
        status: 'INTERNAL_ERROR',
        errorMessage: String(err).slice(0, 2000),
        testResults: [],
      };
    } finally {
      // fs.rm은 심볼릭 링크를 따라가지 않고 링크 자체만 지운다.
      await fs
        .rm(boxDir, { recursive: true, force: true })
        .catch(() => undefined);
      if (inputDir) {
        await fs
          .rm(inputDir, { recursive: true, force: true })
          .catch(() => undefined);
      }
    }
  }

  /** hostTmpBase가 Windows 경로(백슬래시)일 수 있어 POSIX path.join으로는 구분자를 못 알아채므로 직접 결합한다. */
  private hostPathOf(hostTmpBase: string, dir: string): string {
    const hostSep = hostTmpBase.includes('\\') ? '\\' : '/';
    return `${hostTmpBase.replace(/[\\/]+$/, '')}${hostSep}${path.basename(dir)}`;
  }

  /** 테스트에서 대체할 수 있도록 FIFO 생성을 분리해 둔다. */
  protected async createFifos(paths: string[]): Promise<void> {
    await execFileAsync('mkfifo', ['-m', '666', ...paths]);
  }

  /**
   * 인터랙티브 테스트케이스 하나를 채점한다.
   *
   * 예전에는 인터랙터 스크립트와 사용자 프로그램을 한 컨테이너, 같은 uid(nobody)로 돌리면서
   * 정답 파일을 /box/expected.txt에 뒀다. 그러면 사용자 코드가 그 파일이나 인터랙터의
   * /proc/<pid>/fd를 직접 열어 정답을 읽을 수 있었다. 이제 입력·정답은 인터랙터 컨테이너에만
   * 마운트하고, 사용자 컨테이너는 /box(소스·바이너리)와 FIFO 두 개만 본다.
   */
  private async runInteractive(params: {
    submissionId: string;
    tmpBase: string;
    hostTmpBase: string;
    hostBoxDir: string;
    runImage: string;
    runCmdLine: string;
    input: string;
    expected: string;
    timeLimitMs: number;
    memoryLimitMb: number;
  }): Promise<{ user: RunResult; interactor: RunResult }> {
    this.assertImageAllowed(INTERACTOR_IMAGE);
    const judgeDir = await fs.mkdtemp(
      path.join(params.tmpBase, `judge-${params.submissionId}-io-`),
    );
    const pipeDir = await fs.mkdtemp(
      path.join(params.tmpBase, `judge-${params.submissionId}-pipe-`),
    );
    try {
      await fs.writeFile(
        path.join(judgeDir, 'input.txt'),
        params.input,
        'utf-8',
      );
      await fs.writeFile(
        path.join(judgeDir, 'expected.txt'),
        params.expected,
        'utf-8',
      );
      await fs.writeFile(
        path.join(judgeDir, 'interactor.sh'),
        INTERACTOR_SCRIPT,
        'utf-8',
      );
      await this.createFifos([
        path.join(pipeDir, 'j2u'),
        path.join(pipeDir, 'u2j'),
      ]);
      // mkdtemp는 0700으로 만들어서 컨테이너 안의 nobody가 들어가지 못한다.
      await fs.chmod(judgeDir, 0o755);
      await fs.chmod(pipeDir, 0o755);

      const hostJudgeDir = this.hostPathOf(params.hostTmpBase, judgeDir);
      const hostPipeDir = this.hostPathOf(params.hostTmpBase, pipeDir);
      // FIFO 읽기·쓰기는 파일시스템을 바꾸지 않으므로 읽기 전용 마운트로도 된다.
      // 쓰기 가능하게 열어 두면 사용자 코드가 이 디렉터리에 파일을 만들어 디스크를 채울 수 있다.
      const [interactor, user] = await Promise.all([
        this.sandbox.run({
          image: INTERACTOR_IMAGE,
          cmd: ['/bin/sh', '/judge/interactor.sh'],
          binds: [`${hostJudgeDir}:/judge:ro`, `${hostPipeDir}:/pipes:ro`],
          timeoutMs: params.timeLimitMs + INTERACTOR_GRACE_MS,
          memoryLimitMb: INTERACTOR_MEMORY_LIMIT_MB,
        }),
        this.sandbox.run({
          image: params.runImage,
          cmd: [
            '/bin/sh',
            '-c',
            `${params.runCmdLine} </pipes/j2u >/pipes/u2j`,
          ],
          binds: [`${params.hostBoxDir}:/box:ro`, `${hostPipeDir}:/pipes:ro`],
          timeoutMs: params.timeLimitMs,
          memoryLimitMb: params.memoryLimitMb,
        }),
      ]);
      return { user, interactor };
    } finally {
      await fs
        .rm(judgeDir, { recursive: true, force: true })
        .catch(() => undefined);
      await fs
        .rm(pipeDir, { recursive: true, force: true })
        .catch(() => undefined);
    }
  }
}
