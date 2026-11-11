import { Injectable, Logger } from '@nestjs/common';

/** 프론트(PatchNotes.tsx)가 쓰는 필드만 남긴 커밋. */
export interface PatchNoteCommit {
  sha: string;
  html_url: string;
  commit: {
    message: string;
    author: { name: string; date: string };
  };
}

/**
 * GitHub 응답을 그대로 넘기면 커밋 작성자 이메일·계정 정보까지 공개 API로 나간다.
 * 형식이 맞는 항목만 골라 필요한 필드로 다시 만든다.
 */
function toPatchNoteCommits(data: unknown): PatchNoteCommit[] {
  if (!Array.isArray(data)) return [];
  const commits: PatchNoteCommit[] = [];
  for (const item of data as unknown[]) {
    if (!item || typeof item !== 'object') continue;
    const raw = item as {
      sha?: unknown;
      html_url?: unknown;
      commit?: {
        message?: unknown;
        author?: { name?: unknown; date?: unknown } | null;
      } | null;
    };
    const author = raw.commit?.author;
    if (
      typeof raw.sha !== 'string' ||
      typeof raw.html_url !== 'string' ||
      !raw.html_url.startsWith('https://github.com/') ||
      typeof raw.commit?.message !== 'string' ||
      typeof author?.name !== 'string' ||
      typeof author.date !== 'string'
    ) {
      continue;
    }
    commits.push({
      sha: raw.sha,
      html_url: raw.html_url,
      commit: {
        message: raw.commit.message,
        author: { name: author.name, date: author.date },
      },
    });
  }
  return commits;
}

@Injectable()
export class PatchNotesService {
  private readonly logger = new Logger(PatchNotesService.name);
  private cachedCommits: PatchNoteCommit[] = [];
  private lastFetchTime: number = 0;
  // 24시간 캐시 유지 (단위: ms)
  private readonly CACHE_DURATION = 24 * 60 * 60 * 1000;

  async getCommits(): Promise<PatchNoteCommit[]> {
    const now = Date.now();

    // 캐시가 유효하다면 즉시 반환
    if (
      this.cachedCommits.length > 0 &&
      now - this.lastFetchTime < this.CACHE_DURATION
    ) {
      return this.cachedCommits;
    }

    try {
      this.logger.log('Fetching new commits from GitHub API...');
      const response = await fetch(
        'https://api.github.com/repos/ccoid7410-crypto/oj-project/commits?per_page=100',
        {
          headers: {
            'User-Agent': 'durunuri-oj-backend',
          },
        },
      );

      if (!response.ok) {
        throw new Error(`GitHub API responded with status ${response.status}`);
      }

      const data = toPatchNoteCommits(await response.json());
      this.cachedCommits = data;
      this.lastFetchTime = now;
      this.logger.log(
        `Successfully fetched and cached ${data.length} commits.`,
      );

      return this.cachedCommits;
    } catch (error) {
      this.logger.error('Failed to fetch commits from GitHub', error);
      // 에러 발생 시, 실패하더라도 기존 캐시가 있으면 기존 캐시를 유지해서 반환
      return this.cachedCommits;
    }
  }
}
