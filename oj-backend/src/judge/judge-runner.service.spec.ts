import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { JudgeRunnerService } from './judge-runner.service';
import type { JudgeLease } from './judge-protocol';

function lease(overrides: Partial<JudgeLease> = {}): JudgeLease {
  return {
    leaseId: 'lease-1',
    submissionId: 'submission-1',
    attempt: 1,
    language: 'PYTHON3',
    sourceCode: 'print(9)',
    timeLimitMs: 1000,
    memoryLimitMb: 64,
    problemType: 'STANDARD',
    scoringMode: 'TARGET',
    maxScore: 100,
    runnerConfig: {
      fileName: 'main.py',
      compileCmd: null,
      runImage: 'python:3.12-slim',
      runCmd: ['python3', '/box/main.py'],
    },
    testCases: [{ id: 'tc-1', input: '', output: '10' }],
    expiresAt: Date.now() + 60_000,
    ...overrides,
  };
}

describe('JudgeRunnerService problem types', () => {
  const config = {
    get: jest.fn((_key: string, fallback: unknown) => fallback),
  };

  it('calculates a target-accuracy score', async () => {
    const sandbox = {
      run: jest.fn().mockResolvedValue({
        stdout: '9\n',
        stderr: '',
        exitCode: 0,
        timedOut: false,
        outputLimitExceeded: false,
        runtimeMs: 12,
      }),
    };
    const runner = new JudgeRunnerService(sandbox as any, config as any);

    const result = await runner.run(lease({ problemType: 'SCORING' }));

    expect(result.status).toBe('ACCEPTED');
    expect(result.score).toBe(90);
    expect(result.testResults[0].score).toBe(90);
  });

  it('never writes testcase input through a symlink planted during compilation', async () => {
    const victimDir = await fs.mkdtemp(path.join(os.tmpdir(), 'victim-'));
    const victim = path.join(victimDir, 'worker-file.js');
    await fs.writeFile(victim, 'original');
    let symlinkPlanted = false;

    const sandbox = {
      run: jest.fn(async (options: { cmd: string[]; binds: string[] }) => {
        if (options.cmd[0] === 'gcc') {
          // 컴파일 중에 도는 사용자 코드(Nim staticExec 등)를 흉내 낸다.
          const bind = options.binds[0];
          const boxDir = bind.slice(0, bind.lastIndexOf(':/box'));
          try {
            await fs.symlink(victim, path.join(boxDir, 'input.txt'));
            symlinkPlanted = true;
          } catch {
            // Windows에서 권한 없이 심볼릭 링크를 못 만들면 아래 마운트 검사로만 확인한다.
          }
        }
        return {
          stdout: '10\n',
          stderr: '',
          exitCode: 0,
          timedOut: false,
          outputLimitExceeded: false,
          runtimeMs: 5,
        };
      }),
    };
    const runner = new JudgeRunnerService(sandbox as any, config as any);

    try {
      await runner.run(
        lease({
          language: 'C',
          runnerConfig: {
            fileName: 'main.c',
            compileImage: 'gcc:13-bookworm',
            compileCmd: ['gcc', '-o', '/box/a.out', '/box/main.c'],
            runImage: 'gcc:13-bookworm',
            runCmd: ['/box/a.out'],
          },
          testCases: [
            { id: 'tc-1', input: 'attacker controlled', output: '10' },
          ],
        }),
      );

      if (symlinkPlanted) {
        await expect(fs.readFile(victim, 'utf-8')).resolves.toBe('original');
      }
      const runCall = sandbox.run.mock.calls[1][0];
      expect(runCall.cmd.join(' ')).toContain('< /input/input.txt');
      expect(runCall.binds).toEqual(
        expect.arrayContaining([expect.stringMatching(/:\/input:ro$/)]),
      );
    } finally {
      await fs.rm(victimDir, { recursive: true, force: true });
    }
  });

  describe('interactive', () => {
    function interactiveSandbox(interactorExitCode: number, userExitCode = 0) {
      return {
        run: jest.fn((options: { image: string }) =>
          Promise.resolve({
            stdout: options.image.startsWith('busybox:') ? 'unexpected\n' : '',
            stderr: '',
            exitCode: options.image.startsWith('busybox:')
              ? interactorExitCode
              : userExitCode,
            timedOut: false,
            outputLimitExceeded: false,
            runtimeMs: 8,
          }),
        ),
      };
    }

    function interactiveRunner(sandbox: ReturnType<typeof interactiveSandbox>) {
      const runner = new JudgeRunnerService(sandbox as any, config as any);
      jest.spyOn(runner as any, 'createFifos').mockResolvedValue(undefined);
      return runner;
    }

    const interactiveLease = () =>
      lease({
        problemType: 'INTERACTIVE',
        testCases: [{ id: 'tc-1', input: 'question', output: 'answer' }],
      });

    it('maps an interactive transcript mismatch to WRONG_ANSWER', async () => {
      const runner = interactiveRunner(interactiveSandbox(42));

      const result = await runner.run(interactiveLease());

      expect(result.status).toBe('WRONG_ANSWER');
      expect(result.testResults[0].status).toBe('WRONG_ANSWER');
    });

    it('accepts when both the interactor and the program exit cleanly', async () => {
      const runner = interactiveRunner(interactiveSandbox(0));

      const result = await runner.run(interactiveLease());

      expect(result.status).toBe('ACCEPTED');
    });

    it('never mounts the expected answers into the user container', async () => {
      const sandbox = interactiveSandbox(0);
      const runner = interactiveRunner(sandbox);

      await runner.run(interactiveLease());

      const userRun = sandbox.run.mock.calls
        .map(([options]) => options as { image: string; binds: string[] })
        .find((options) => !options.image.startsWith('busybox:'));
      expect(userRun).toBeDefined();
      expect(userRun!.binds.some((bind) => bind.includes(':/judge'))).toBe(
        false,
      );
    });
  });
});
