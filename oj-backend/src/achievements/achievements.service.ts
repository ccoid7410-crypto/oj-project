import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { Achievement } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import type { CreateAchievementDto } from './dto/achievement.dto';

function serialize(
  achievement: Achievement & { createdBy: { username: string } },
) {
  return {
    ...achievement,
    username: achievement.createdBy.username,
    createdAt: achievement.createdAt.toISOString(),
    updatedAt: undefined,
    createdBy: undefined,
  };
}

@Injectable()
export class AchievementsService {
  constructor(private readonly prisma: PrismaService) {}

  async list() {
    const rows = await this.prisma.achievement.findMany({
      include: { createdBy: { select: { username: true } } },
      orderBy: [{ year: 'desc' }, { createdAt: 'desc' }],
    });
    return rows.map(serialize);
  }

  async create(userId: string, dto: CreateAchievementDto) {
    const row = await this.prisma.achievement.create({
      data: {
        type: dto.type,
        year: dto.year,
        contestName: dto.contestName.trim(),
        award: dto.award?.trim() ?? '',
        detail: dto.detail?.trim() ?? '',
        createdById: userId,
      },
      include: { createdBy: { select: { username: true } } },
    });
    return serialize(row);
  }

  async remove(id: string, userId: string, role: string) {
    const row = await this.prisma.achievement.findUnique({ where: { id } });
    if (!row) throw new NotFoundException('성과 기록을 찾을 수 없습니다.');
    if (role !== 'ADMIN' && row.createdById !== userId)
      throw new ForbiddenException('본인이 등록한 기록만 삭제할 수 있습니다.');
    await this.prisma.achievement.delete({ where: { id } });
    return { deleted: true };
  }
}
