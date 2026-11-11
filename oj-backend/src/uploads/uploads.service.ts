import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  PayloadTooLargeException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { promises as fs } from 'fs';
import { join } from 'path';
import { UPLOADS_ROOT } from '../banner/banner.service';
import { PrismaService } from '../prisma/prisma.service';

export const IMAGES_DIR = join(UPLOADS_ROOT, 'images');

const MB = 1024 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;

// 업로드 직후 아직 글에 붙이기 전인 파일을 지우지 않도록, 이만큼 지난 파일만 고아 후보로 본다.
const ORPHAN_MIN_AGE_MS = 7 * DAY_MS;
const ORPHAN_SWEEP_INTERVAL_MS = DAY_MS;

// uploads.controller.ts가 만드는 파일 이름(UUID + 고정 확장자)만 대상으로 한다.
const UPLOAD_FILENAME =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:png|jpg|webp|gif)$/;
const UPLOAD_REFERENCE =
  /\/uploads\/images\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:png|jpg|webp|gif))/g;

// 이미지 URL이 들어갈 일이 없고 크기만 큰 테이블은 참조 검색에서 뺀다.
const SKIPPED_TABLES = new Set([
  '_prisma_migrations',
  'image_uploads',
  'submissions',
  'submission_test_results',
  'test_cases',
  'email_verification_tokens',
  'api_keys',
  'mail_config',
]);

type OrphanCleanupMode = 'off' | 'report' | 'delete';

/**
 * 본문 이미지 업로드의 사용자별 용량 제한과 고아 파일 정리.
 *
 * 고아 판정은 "DB 어디에도 /uploads/images/<파일명> 문자열이 없는 파일"이다. 사용자는 URL을
 * 어느 본문에든 붙여 넣을 수 있으므로 특정 컬럼 목록을 하드코딩하지 않고, information_schema로
 * 모든 문자열 컬럼을 찾아 검색한다(새 테이블이 생겨도 자동으로 포함된다).
 * 잘못 지우면 되돌릴 수 없으므로 기본값은 로그만 남기는 report이고, 결과를 확인한 뒤
 * UPLOAD_ORPHAN_CLEANUP=delete로 켠다.
 */
@Injectable()
export class UploadsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(UploadsService.name);
  private readonly dailyLimitBytes: number;
  private readonly totalLimitBytes: number;
  private readonly cleanupMode: OrphanCleanupMode;
  private timer?: NodeJS.Timeout;
  private initialTimer?: NodeJS.Timeout;
  /** 테스트에서 임시 디렉터리로 바꿀 수 있게 필드로 둔다. */
  protected imagesDir = IMAGES_DIR;

  constructor(
    private readonly prisma: PrismaService,
    config: ConfigService,
  ) {
    this.dailyLimitBytes = this.positiveMb(config, 'UPLOAD_USER_DAILY_MB', 50);
    this.totalLimitBytes = this.positiveMb(config, 'UPLOAD_USER_TOTAL_MB', 300);
    const mode = config.get<string>('UPLOAD_ORPHAN_CLEANUP', 'report');
    this.cleanupMode = mode === 'off' || mode === 'delete' ? mode : 'report';
  }

  private positiveMb(
    config: ConfigService,
    key: string,
    fallbackMb: number,
  ): number {
    const value = Number(config.get<string>(key));
    return (Number.isFinite(value) && value > 0 ? value : fallbackMb) * MB;
  }

  onModuleInit() {
    if (this.cleanupMode === 'off') return;
    this.timer = setInterval(
      () => void this.sweepOrphans(),
      ORPHAN_SWEEP_INTERVAL_MS,
    );
    this.timer.unref?.();
    // 배포가 하루보다 잦으면 위 주기가 한 번도 안 돌 수 있어서, 기동 직후 부하가 가라앉은 뒤 한 번 돈다.
    this.initialTimer = setTimeout(() => void this.sweepOrphans(), 10 * 60_000);
    this.initialTimer.unref?.();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
    if (this.initialTimer) clearTimeout(this.initialTimer);
  }

  /** 이번 파일을 더하면 하루/전체 한도를 넘는지 확인한다. 넘으면 예외. */
  async assertWithinQuota(userId: string, incomingBytes: number) {
    const since = new Date(Date.now() - DAY_MS);
    const [daily, total] = await Promise.all([
      this.prisma.imageUpload.aggregate({
        where: { userId, createdAt: { gte: since } },
        _sum: { bytes: true },
      }),
      this.prisma.imageUpload.aggregate({
        where: { userId },
        _sum: { bytes: true },
      }),
    ]);
    if ((daily._sum.bytes ?? 0) + incomingBytes > this.dailyLimitBytes) {
      throw new PayloadTooLargeException(
        `하루 이미지 업로드 한도(${this.dailyLimitBytes / MB}MB)를 넘었습니다. 내일 다시 시도해주세요.`,
      );
    }
    if ((total._sum.bytes ?? 0) + incomingBytes > this.totalLimitBytes) {
      throw new PayloadTooLargeException(
        `계정당 이미지 업로드 한도(${this.totalLimitBytes / MB}MB)를 넘었습니다. 관리자에게 문의해주세요.`,
      );
    }
  }

  async record(userId: string, filename: string, bytes: number) {
    await this.prisma.imageUpload.create({
      data: { userId, filename, bytes },
    });
  }

  /** 오래된 업로드 파일 중 DB 어디에서도 참조하지 않는 것을 보고하거나 지운다. */
  async sweepOrphans(now = Date.now()): Promise<string[]> {
    try {
      const candidates = await this.oldUploadFiles(now);
      if (candidates.length === 0) return [];

      const referenced = await this.referencedFilenames();
      const orphans = candidates.filter((name) => !referenced.has(name));
      if (orphans.length === 0) return [];

      if (this.cleanupMode !== 'delete') {
        this.logger.warn(
          `참조되지 않는 업로드 이미지 ${orphans.length}개 발견(삭제하지 않음, UPLOAD_ORPHAN_CLEANUP=delete로 켜면 삭제): ${orphans.slice(0, 20).join(', ')}`,
        );
        return orphans;
      }

      for (const name of orphans) {
        await fs.unlink(join(this.imagesDir, name)).catch(() => undefined);
      }
      await this.prisma.imageUpload.deleteMany({
        where: { filename: { in: orphans } },
      });
      this.logger.warn(
        `참조되지 않는 업로드 이미지 ${orphans.length}개 삭제함`,
      );
      return orphans;
    } catch (error) {
      this.logger.warn(`업로드 이미지 정리 실패: ${String(error)}`);
      return [];
    }
  }

  private async oldUploadFiles(now: number): Promise<string[]> {
    let names: string[];
    try {
      names = await fs.readdir(this.imagesDir);
    } catch {
      return [];
    }
    const old: string[] = [];
    for (const name of names) {
      if (!UPLOAD_FILENAME.test(name)) continue;
      const stat = await fs.stat(join(this.imagesDir, name)).catch(() => null);
      if (stat?.isFile() && now - stat.mtimeMs >= ORPHAN_MIN_AGE_MS) {
        old.push(name);
      }
    }
    return old;
  }

  private async referencedFilenames(): Promise<Set<string>> {
    const columns = await this.prisma.$queryRaw<
      Array<{ table_name: string; column_name: string; data_type: string }>
    >`
      SELECT table_name, column_name, data_type
      FROM information_schema.columns
      WHERE table_schema = current_schema()
        AND (
          data_type IN ('text', 'character varying')
          OR (data_type = 'ARRAY' AND udt_name IN ('_text', '_varchar'))
        )
    `;

    const referenced = new Set<string>();
    for (const column of columns) {
      if (SKIPPED_TABLES.has(column.table_name)) continue;
      // 식별자는 information_schema에서 온 값이지만 그래도 따옴표를 이스케이프해 넣는다.
      const table = `"${column.table_name.replace(/"/g, '""')}"`;
      const name = `"${column.column_name.replace(/"/g, '""')}"`;
      const expr =
        column.data_type === 'ARRAY' ? `array_to_string(${name}, ' ')` : name;
      const rows = await this.prisma.$queryRaw<Array<{ value: string }>>`
        SELECT ${Prisma.raw(expr)} AS value
        FROM ${Prisma.raw(table)}
        WHERE ${Prisma.raw(expr)} LIKE '%/uploads/images/%'
      `;
      for (const row of rows) {
        for (const match of row.value.matchAll(UPLOAD_REFERENCE)) {
          referenced.add(match[1]);
        }
      }
    }
    return referenced;
  }
}
