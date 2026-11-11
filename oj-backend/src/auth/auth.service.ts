import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcrypt';
import { createHash, randomBytes } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { MailService } from '../mail/mail.service';
import { SignupDto } from './dto/signup.dto';
import { LoginDto } from './dto/login.dto';
import { requireFrontendOrigin } from '../common/security-config';

const VERIFICATION_TOKEN_TTL_MS = 24 * 60 * 60 * 1000; // 24시간

// 없는 계정으로 로그인할 때도 같은 비용의 bcrypt 비교를 하기 위한 고정 해시(cost 10, 어떤 계정과도 무관).
const DUMMY_PASSWORD_HASH =
  '$2b$10$4WAK38MxLUIJgEf4GmyHcOK6jlQT8FuWREidZIqAJE0Ytm25Q9sRu';

function sha256(v: string): string {
  return createHash('sha256').update(v).digest('hex');
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

function assertBcryptPasswordLength(password: string): void {
  // bcrypt는 72바이트 뒤를 무시한다. 서로 다른 비밀번호가 같은 값으로 취급되지 않도록 명시적으로 막는다.
  if (Buffer.byteLength(password, 'utf8') > 72) {
    throw new BadRequestException(
      '비밀번호는 UTF-8 기준 72바이트 이하여야 합니다.',
    );
  }
}

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwtService: JwtService,
    private readonly mail: MailService,
    private readonly config: ConfigService,
  ) {}

  /** 허용 이메일 도메인. 학교 계정으로만 가입을 받기 위함 (env로 바꿀 수 있게 하되 기본값은 cbsh.hs.kr). */
  private get allowedEmailDomain(): string {
    return this.config
      .get<string>('SIGNUP_EMAIL_DOMAIN', 'cbsh.hs.kr')
      .trim()
      .toLowerCase();
  }

  async signup(dto: SignupDto) {
    const email = normalizeEmail(dto.email);
    const domain = email.split('@')[1];
    if (domain !== this.allowedEmailDomain) {
      throw new BadRequestException(
        `@${this.allowedEmailDomain} 이메일로만 가입할 수 있습니다.`,
      );
    }
    assertBcryptPasswordLength(dto.password);

    // 인증 전 계정은 이메일 주인임이 확인되지 않은 상태다. 남이 내 이메일로 먼저 가입해 두면
    // 나는 영영 가입할 수 없었으므로, 같은 이메일의 미인증 계정은 새 가입 정보로 덮어쓴다.
    // (인증할 때 비밀번호를 다시 확인하므로, 덮어쓴 쪽이 메일을 못 받으면 인증할 수 없다)
    const emailOwner = await this.prisma.user.findFirst({
      where: { email: { equals: email, mode: 'insensitive' } },
    });
    if (emailOwner?.emailVerified) {
      throw new ConflictException(
        '이미 사용 중인 이메일 또는 username 입니다.',
      );
    }
    const usernameOwner = await this.prisma.user.findUnique({
      where: { username: dto.username },
    });
    if (usernameOwner && usernameOwner.id !== emailOwner?.id) {
      throw new ConflictException(
        '이미 사용 중인 이메일 또는 username 입니다.',
      );
    }

    if (dto.studentId) {
      const studentIdOwner = await this.prisma.user.findUnique({
        where: { studentId: dto.studentId },
      });
      if (studentIdOwner && studentIdOwner.id !== emailOwner?.id) {
        if (studentIdOwner.emailVerified) {
          throw new ConflictException('이미 다른 계정에 등록된 학번입니다.');
        }
        // 인증하지 않은 계정이 학번만 선점하고 있으면 풀어 준다.
        await this.prisma.user.update({
          where: { id: studentIdOwner.id },
          data: { studentId: null },
        });
      }
    }

    const name = dto.name.trim();
    if (!name) throw new BadRequestException('이름을 입력해주세요.');

    const passwordHash = await bcrypt.hash(dto.password, 10);
    const data = {
      email,
      username: dto.username,
      passwordHash,
      name,
      studentId: dto.studentId ?? null,
    };
    const user = emailOwner
      ? await this.prisma.user.update({ where: { id: emailOwner.id }, data })
      : await this.prisma.user.create({ data });

    const mailSent = await this.issueAndSendVerification(
      user.id,
      user.email,
      user.username,
    );

    // 이메일 인증 전에는 로그인할 수 없으므로, 여기서는 토큰을 주지 않고 안내만 반환한다.
    return {
      requiresEmailVerification: true,
      message: mailSent
        ? `${user.email}로 인증 메일을 보냈습니다. 메일함을 확인해주세요.`
        : '계정은 생성됐지만 인증 메일 발송에 실패했습니다. 관리자에게 메일 설정 확인을 요청하거나 잠시 뒤 다시 발송을 시도해주세요.',
    };
  }

  /**
   * 로그인 식별자를 실제 계정으로 해석한다. 이메일 전체 / 이메일 아이디만(도메인 자동 완성) /
   * 사용자명(username은 유일값이라 그대로 조회) 순으로 시도해서 처음 일치하는 계정을 쓴다.
   */
  private async resolveLoginUser(identifier: string) {
    const id = identifier.trim();
    const domain = this.allowedEmailDomain;

    if (id.includes('@')) {
      return this.prisma.user.findFirst({
        where: { email: { equals: id.toLowerCase(), mode: 'insensitive' } },
      });
    }

    // 사용자명 우선 (이메일 아이디와 겹치면 어차피 같은 사람일 가능성이 높다)
    const byUsername = await this.prisma.user.findUnique({
      where: { username: id },
    });
    if (byUsername) return byUsername;

    // 이메일 아이디만 입력 → 도메인 자동 완성. ex) cbsh12345 → cbsh12345@cbsh.hs.kr
    return this.prisma.user.findFirst({
      where: {
        email: { equals: `${id}@${domain}`.toLowerCase(), mode: 'insensitive' },
      },
    });
  }

  async login(dto: LoginDto) {
    const user = await this.resolveLoginUser(dto.identifier);
    if (!user) {
      // 없는 계정이면 bcrypt를 건너뛰어 응답이 눈에 띄게 빨라지고, 그 차이로 계정 존재 여부가 드러난다.
      await bcrypt.compare(dto.password, DUMMY_PASSWORD_HASH);
      throw new UnauthorizedException(
        '이메일 또는 비밀번호가 올바르지 않습니다.',
      );
    }

    const passwordMatches = await bcrypt.compare(
      dto.password,
      user.passwordHash,
    );
    if (!passwordMatches) {
      throw new UnauthorizedException(
        '이메일 또는 비밀번호가 올바르지 않습니다.',
      );
    }
    if (user.banned) {
      throw new ForbiddenException(
        `정지된 계정입니다.${user.bannedReason ? ` 사유: ${user.bannedReason}` : ''}`,
      );
    }
    if (!user.emailVerified) {
      throw new ForbiddenException(
        '이메일 인증이 필요합니다. 메일함을 확인하거나 인증 메일을 다시 요청하세요.',
      );
    }

    return this.buildAuthResponse(user);
  }

  private async issueAndSendVerification(
    userId: string,
    email: string,
    username: string,
  ): Promise<boolean> {
    const raw = randomBytes(32).toString('hex');
    await this.prisma.emailVerificationToken.deleteMany({ where: { userId } });
    await this.prisma.emailVerificationToken.create({
      data: {
        userId,
        tokenHash: sha256(raw),
        expiresAt: new Date(Date.now() + VERIFICATION_TOKEN_TTL_MS),
      },
    });
    const frontendUrl = requireFrontendOrigin(
      this.config,
      this.config.get<string>('NODE_ENV') === 'production',
    );
    const verifyUrl = `${frontendUrl}/verify-email?token=${raw}`;
    try {
      await this.mail.sendVerificationEmail(email, verifyUrl, username);
      return true;
    } catch (err) {
      this.logger.error(
        `인증 메일 발송 실패(${email}): ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  }

  async resendVerification(email: string) {
    const user = await this.prisma.user.findFirst({
      where: { email: { equals: normalizeEmail(email), mode: 'insensitive' } },
    });
    // 계정 존재 여부를 굳이 노출하지 않는다 (이메일 존재 여부 스캐닝 방지).
    if (!user || user.emailVerified) {
      return {
        message:
          '해당 이메일이 가입돼 있고 아직 인증 전이라면 인증 메일을 다시 보냈습니다.',
      };
    }
    await this.issueAndSendVerification(user.id, user.email, user.username);
    return {
      message:
        '해당 이메일이 가입돼 있고 아직 인증 전이라면 인증 메일을 다시 보냈습니다.',
    };
  }

  async verifyEmail(token: string, password: string) {
    const now = new Date();
    const tokenHash = sha256(token);
    const record = await this.prisma.emailVerificationToken.findUnique({
      where: { tokenHash },
      include: { user: true },
    });
    if (!record || record.expiresAt < now) {
      throw new BadRequestException('유효하지 않거나 만료된 인증 링크입니다.');
    }
    // 링크(메일함 접근)와 비밀번호(가입한 사람)가 같은 사람임을 확인한다. 틀려도 토큰은
    // 소비하지 않아서 진짜 가입자가 다시 시도할 수 있다.
    if (!(await bcrypt.compare(password, record.user.passwordHash))) {
      throw new ForbiddenException(
        '비밀번호가 올바르지 않습니다. 가입할 때 정한 비밀번호를 입력해주세요.',
      );
    }

    // deleteMany의 count를 트랜잭션 안에서 확인해 동시에 같은 링크를 눌러도 정확히 한 요청만
    // 토큰을 소비하고 JWT를 받을 수 있게 한다.
    const user = await this.prisma.$transaction(async (tx) => {
      const consumed = await tx.emailVerificationToken.deleteMany({
        where: { tokenHash, expiresAt: { gte: now } },
      });
      if (consumed.count !== 1) {
        throw new BadRequestException(
          '이미 사용했거나 만료된 인증 링크입니다.',
        );
      }
      const updated = await tx.user.update({
        where: { id: record.userId },
        data: { emailVerified: true },
      });
      await tx.emailVerificationToken.deleteMany({
        where: { userId: updated.id },
      });
      return updated;
    });

    if (user.banned) {
      throw new ForbiddenException(
        `정지된 계정입니다.${user.bannedReason ? ` 사유: ${user.bannedReason}` : ''}`,
      );
    }

    // 인증 완료 직후에는 그대로 로그인시켜 UX를 매끄럽게 한다.
    return this.buildAuthResponse(user);
  }

  private buildAuthResponse(user: {
    id: string;
    email: string;
    username: string;
    name?: string | null;
    preferredLanguage?: string | null;
    role: string;
    customTitle?: string | null;
    rating?: number;
    studentId?: string | null;
    theme?: string;
    mustChangePassword?: boolean;
    authVersion?: number;
  }) {
    const payload = {
      sub: user.id,
      email: user.email,
      role: user.role,
      ver: user.authVersion ?? 0,
    };
    return {
      accessToken: this.jwtService.sign(payload),
      user: {
        id: user.id,
        email: user.email,
        username: user.username,
        // name이 빠지면 프론트가 "이름 미등록"으로 판단해 로그인 때마다 등록을 강요하게 된다
        name: user.name ?? null,
        preferredLanguage: user.preferredLanguage ?? null,
        role: user.role,
        customTitle: user.customTitle ?? null,
        rating: user.rating ?? 0,
        studentId: user.studentId ?? null,
        theme: user.theme ?? 'system',
        mustChangePassword: user.mustChangePassword ?? false,
      },
    };
  }
}
