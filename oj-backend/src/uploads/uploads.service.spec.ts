import { PayloadTooLargeException } from '@nestjs/common';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { UploadsService } from './uploads.service';

const OLD_FILE = '11111111-1111-4111-8111-111111111111.png';
const USED_FILE = '22222222-2222-4222-8222-222222222222.png';
const NEW_FILE = '33333333-3333-4333-8333-333333333333.png';

describe('UploadsService', () => {
  const prisma = {
    imageUpload: {
      aggregate: jest.fn(),
      create: jest.fn(),
      deleteMany: jest.fn(),
    },
    $queryRaw: jest.fn(),
  };

  function service(mode = 'report') {
    const config = {
      get: jest.fn((key: string, fallback?: unknown) =>
        key === 'UPLOAD_ORPHAN_CLEANUP' ? mode : fallback,
      ),
    };
    return new UploadsService(prisma as any, config as any);
  }

  beforeEach(() => jest.clearAllMocks());

  describe('quota', () => {
    it('rejects an upload that would exceed the daily limit', async () => {
      prisma.imageUpload.aggregate
        .mockResolvedValueOnce({ _sum: { bytes: 49 * 1024 * 1024 } })
        .mockResolvedValueOnce({ _sum: { bytes: 49 * 1024 * 1024 } });

      await expect(
        service().assertWithinQuota('user-1', 2 * 1024 * 1024),
      ).rejects.toBeInstanceOf(PayloadTooLargeException);
    });

    it('allows an upload within both limits', async () => {
      prisma.imageUpload.aggregate.mockResolvedValue({ _sum: { bytes: null } });

      await expect(
        service().assertWithinQuota('user-1', 1024),
      ).resolves.toBeUndefined();
    });
  });

  describe('orphan sweep', () => {
    let dir: string;

    beforeEach(async () => {
      dir = await fs.mkdtemp(path.join(os.tmpdir(), 'uploads-spec-'));
      const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
      for (const name of [OLD_FILE, USED_FILE, NEW_FILE]) {
        await fs.writeFile(path.join(dir, name), 'x');
      }
      await fs.utimes(path.join(dir, OLD_FILE), eightDaysAgo, eightDaysAgo);
      await fs.utimes(path.join(dir, USED_FILE), eightDaysAgo, eightDaysAgo);
      // 1) 문자열 컬럼 목록, 2) 그 컬럼에서 참조를 찾은 결과
      prisma.$queryRaw
        .mockResolvedValueOnce([
          {
            table_name: 'community_posts',
            column_name: 'content',
            data_type: 'text',
          },
          {
            table_name: 'submissions',
            column_name: 'sourceCode',
            data_type: 'text',
          },
        ])
        .mockResolvedValueOnce([
          { value: `본문 ![](/api/uploads/images/${USED_FILE}) 끝` },
        ]);
    });

    afterEach(async () => {
      await fs.rm(dir, { recursive: true, force: true });
    });

    function withDir(instance: UploadsService) {
      (instance as unknown as { imagesDir: string }).imagesDir = dir;
      return instance;
    }

    it('only reports old, unreferenced files by default', async () => {
      const orphans = await withDir(service()).sweepOrphans();

      expect(orphans).toEqual([OLD_FILE]);
      await expect(fs.stat(path.join(dir, OLD_FILE))).resolves.toBeDefined();
      // 큰 테이블(submissions)은 검색하지 않는다.
      expect(prisma.$queryRaw).toHaveBeenCalledTimes(2);
    });

    it('deletes only old, unreferenced files when enabled', async () => {
      const orphans = await withDir(service('delete')).sweepOrphans();

      expect(orphans).toEqual([OLD_FILE]);
      await expect(fs.stat(path.join(dir, OLD_FILE))).rejects.toThrow();
      await expect(fs.stat(path.join(dir, USED_FILE))).resolves.toBeDefined();
      await expect(fs.stat(path.join(dir, NEW_FILE))).resolves.toBeDefined();
      expect(prisma.imageUpload.deleteMany).toHaveBeenCalledWith({
        where: { filename: { in: [OLD_FILE] } },
      });
    });
  });
});
