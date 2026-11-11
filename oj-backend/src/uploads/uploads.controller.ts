import {
  Controller,
  Post,
  UseInterceptors,
  UploadedFile,
  BadRequestException,
  UseGuards,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';
import { diskStorage } from 'multer';
import { randomUUID } from 'crypto';
import {
  bannerBytesMatchMime,
  BANNER_EXTENSION_BY_MIME,
} from '../banner/banner.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import type { RequestUser } from '../auth/jwt.strategy';
import { promises as fs, mkdirSync } from 'fs';
import { IMAGES_DIR, UploadsService } from './uploads.service';

const ALLOWED_MIME = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

try {
  mkdirSync(IMAGES_DIR, { recursive: true });
} catch {
  // 디렉터리를 못 만들면 업로드 시점에 multer가 오류를 내므로 여기서는 기동을 막지 않는다.
}

@Controller('uploads')
export class UploadsController {
  constructor(private readonly uploads: UploadsService) {}

  @Post('image')
  @UseGuards(JwtAuthGuard) // 로그인한 유저 누구나 업로드 가능 (동아리 게시글 등 확장 고려)
  // 전역 한도(분당 120회)로는 장당 최대 크기 기준 분당 1GB 가까이 디스크를 채울 수 있다.
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @UseInterceptors(
    FileInterceptor('image', {
      storage: diskStorage({
        destination: IMAGES_DIR,
        filename: (_req, file, cb) =>
          cb(
            null,
            `${randomUUID()}${BANNER_EXTENSION_BY_MIME[file.mimetype] ?? ''}`,
          ),
      }),
      // nginx가 /api 요청 본문을 6MB로 자르므로 그보다 작게 잡아, 큰 파일에도 nginx HTML 오류 대신
      // 이 API의 JSON 오류가 나가게 한다.
      limits: { fileSize: 5 * 1024 * 1024 }, // 5MB
      fileFilter: (_req, file, cb) => {
        if (!ALLOWED_MIME.has(file.mimetype)) {
          cb(
            new BadRequestException(
              'png/jpeg/webp/gif 이미지만 업로드할 수 있습니다.',
            ),
            false,
          );
          return;
        }
        cb(null, true);
      },
    }),
  )
  async uploadImage(
    @CurrentUser() user: RequestUser,
    @UploadedFile() image?: Express.Multer.File,
  ) {
    if (!image) {
      throw new BadRequestException('이미지 파일이 없습니다.');
    }
    try {
      const bytes = await fs.readFile(image.path);
      if (!bannerBytesMatchMime(bytes, image.mimetype)) {
        throw new BadRequestException(
          '이미지 파일 내용이 선언한 형식과 일치하지 않습니다.',
        );
      }
      await this.uploads.assertWithinQuota(user.userId, image.size);
      await this.uploads.record(user.userId, image.filename, image.size);
    } catch (error) {
      // multer가 이미 디스크에 써 둔 파일을 남기지 않는다.
      await fs.unlink(image.path).catch(() => {});
      throw error;
    }

    // Nginx가 /api/ -> api:3000/ 로 프록시하므로 /api/uploads/images/...
    return { url: `/api/uploads/images/${image.filename}` };
  }
}
