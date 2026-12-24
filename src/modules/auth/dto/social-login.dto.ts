import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsIn, IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';
import { Role } from '@prisma/client';
import { CLIENT_ROLES } from '../../../common/constants/roles';

export class SocialLoginDto {
  @ApiProperty({
    description:
      'ID token received from Google Sign-In SDK, Firebase Auth (google.com provider), or Apple Sign-In SDK',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(4096)
  idToken!: string;

  @ApiProperty({ enum: CLIENT_ROLES, example: Role.CUSTOMER })
  @IsIn(CLIENT_ROLES)
  role!: Role;

  @ApiPropertyOptional({
    example: true,
    description: 'Required only for new accounts; returning users may omit it',
  })
  @IsOptional()
  @IsBoolean()
  acceptTerms?: boolean;

  /** Optional: client ka random nonce (provider token ke nonce se match hota hai). */
  @ApiPropertyOptional({
    description:
      'Optional nonce for replay protection (validated for raw Google/Apple ID tokens; skipped for Firebase ID tokens)',
  })
  @IsOptional()
  @IsString()
  @MaxLength(128)
  nonce?: string;

  /** Apple naam sirf pehli baar app ko deta hai, wohi yahan bhejo. */
  @ApiPropertyOptional({ description: 'Full name (provided by Apple on first sign-in)' })
  @IsOptional()
  @IsString()
  @MaxLength(80)
  fullName?: string;
}

