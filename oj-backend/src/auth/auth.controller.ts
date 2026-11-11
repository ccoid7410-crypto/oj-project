import { Body, Controller, Post } from '@nestjs/common';
import { IsEmail, IsString, Length, MaxLength } from 'class-validator';
import { Throttle } from '@nestjs/throttler';
import { AuthService } from './auth.service';
import { SignupDto } from './dto/signup.dto';
import { LoginDto } from './dto/login.dto';

class ResendVerificationDto {
  @IsEmail()
  @MaxLength(254)
  email: string;
}

class VerifyEmailDto {
  @IsString()
  @Length(64, 64)
  token: string;

  // 가입 때 정한 비밀번호. 링크만으로 인증하면 남의 이메일로 먼저 가입해 둔 계정을
  // 진짜 메일 주인이 클릭 한 번으로 "내 계정"처럼 인증해 주게 된다.
  @IsString()
  @MaxLength(128)
  password: string;
}

@Controller('auth')
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  // 계정 대량 생성/스팸 방지: 같은 IP에서 1분에 5번까지만.
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('signup')
  signup(@Body() dto: SignupDto) {
    return this.authService.signup(dto);
  }

  // 무차별 대입(brute force) 방지: 같은 IP에서 1분에 10번까지만.
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('login')
  login(@Body() dto: LoginDto) {
    return this.authService.login(dto);
  }

  // 비밀번호를 함께 받으므로 로그인과 같은 한도를 건다.
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('verify-email')
  verifyEmail(@Body() dto: VerifyEmailDto) {
    return this.authService.verifyEmail(dto.token, dto.password);
  }

  // 재발송 남용 방지: 같은 IP에서 1분에 3번까지만.
  @Throttle({ default: { limit: 3, ttl: 60_000 } })
  @Post('resend-verification')
  resendVerification(@Body() dto: ResendVerificationDto) {
    return this.authService.resendVerification(dto.email);
  }
}
