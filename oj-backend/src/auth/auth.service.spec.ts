import { ConflictException, ForbiddenException } from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { AuthService } from './auth.service';

describe('AuthService account pre-hijacking defenses', () => {
  const prisma = {
    user: {
      findFirst: jest.fn(),
      findUnique: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    },
    emailVerificationToken: {
      findUnique: jest.fn(),
      deleteMany: jest.fn(),
      create: jest.fn(),
    },
    $transaction: jest.fn(),
  };
  const jwt = { sign: jest.fn(() => 'jwt') };
  const mail = { sendVerificationEmail: jest.fn() };
  const config = {
    get: jest.fn((key: string, fallback?: unknown) =>
      key === 'FRONTEND_URL' ? 'http://localhost:5173' : fallback,
    ),
  };
  const service = new AuthService(
    prisma as any,
    jwt as any,
    mail as any,
    config as any,
  );

  const signupDto = {
    email: 'victim@cbsh.hs.kr',
    username: 'victim',
    name: '피해자',
    password: 'victim-password',
  };

  beforeEach(() => {
    jest.clearAllMocks();
    prisma.user.findUnique.mockResolvedValue(null);
    prisma.user.update.mockImplementation(({ data }) =>
      Promise.resolve({ id: 'squatted', ...data }),
    );
    prisma.user.create.mockImplementation(({ data }) =>
      Promise.resolve({ id: 'new', ...data }),
    );
  });

  it('lets the real owner reclaim an unverified account registered with their email', async () => {
    prisma.user.findFirst.mockResolvedValue({
      id: 'squatted',
      email: signupDto.email,
      username: 'attacker',
      emailVerified: false,
    });

    await service.signup(signupDto);

    expect(prisma.user.create).not.toHaveBeenCalled();
    expect(prisma.user.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'squatted' },
        data: expect.objectContaining({ username: 'victim' }),
      }),
    );
    expect(mail.sendVerificationEmail).toHaveBeenCalledWith(
      signupDto.email,
      expect.any(String),
      'victim',
    );
  });

  it('still rejects signup for an email that is already verified', async () => {
    prisma.user.findFirst.mockResolvedValue({
      id: 'owner',
      email: signupDto.email,
      emailVerified: true,
    });

    await expect(service.signup(signupDto)).rejects.toBeInstanceOf(
      ConflictException,
    );
  });

  it('refuses to verify an email when the password does not match the signup', async () => {
    prisma.emailVerificationToken.findUnique.mockResolvedValue({
      userId: 'squatted',
      expiresAt: new Date(Date.now() + 60_000),
      user: { passwordHash: await bcrypt.hash('attacker-password', 4) },
    });

    await expect(
      service.verifyEmail('a'.repeat(64), 'victim-password'),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});
