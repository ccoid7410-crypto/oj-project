import { Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

export class CreateAchievementDto {
  @IsIn(['PARTICIPATION', 'FINALIST', 'AWARD'])
  type: 'PARTICIPATION' | 'FINALIST' | 'AWARD';

  @Type(() => Number)
  @IsInt()
  @Min(2000)
  @Max(2100)
  year: number;

  @IsString()
  @MinLength(1, { message: '대회명을 입력해주세요.' })
  @MaxLength(120)
  contestName: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  award?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  detail?: string;
}
