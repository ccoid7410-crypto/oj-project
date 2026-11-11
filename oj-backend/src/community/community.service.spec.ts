import { ForbiddenException } from '@nestjs/common';
import { CommunityService } from './community.service';

describe('CommunityService club board write access', () => {
  const prisma = {
    communityPost: { findUnique: jest.fn() },
    communityComment: { findUnique: jest.fn(), create: jest.fn() },
    communityPostVote: { findUnique: jest.fn() },
    communityTag: { findUnique: jest.fn(), create: jest.fn() },
    user: { findUnique: jest.fn() },
  };
  const notifications = { notifyMentions: jest.fn() };
  const service = new CommunityService(prisma as any, notifications as any);

  beforeEach(() => {
    jest.clearAllMocks();
    prisma.communityPost.findUnique.mockResolvedValue({
      id: 'club-post',
      board: 'CLUB',
    });
  });

  it('blocks non-members from commenting on a club post', async () => {
    await expect(
      service.addComment('club-post', 'outsider', 'USER', 'hi'),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.communityComment.create).not.toHaveBeenCalled();
  });

  it('blocks non-members from voting on a club post', async () => {
    await expect(
      service.votePost('club-post', 'outsider', 'USER', 1),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('blocks non-members from voting on a club comment', async () => {
    prisma.communityComment.findUnique.mockResolvedValue({
      id: 'c-1',
      post: { board: 'CLUB' },
    });
    await expect(
      service.voteComment('c-1', 'outsider', 'USER', 1),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('blocks non-members from creating club tags', async () => {
    await expect(
      service.createTag('CLUB', 'tag', 'outsider', 'USER'),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.communityTag.create).not.toHaveBeenCalled();
  });
});
