import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  HttpException,
  HttpStatus,
  Patch,
  Req,
  Res,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Role } from '@prisma/client';
import type { Request, Response } from 'express';
import { AllowIncompleteProfile } from '../../common/decorators/allow-incomplete-profile.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { ageInYears, parseIsoDate } from '../../common/utils/date.util';
import { toE164 } from '../../common/utils/phone.util';
import { AuthUser } from '../auth/interfaces/jwt-payload.interface';
import { PasswordService } from '../auth/password.service';
import { RefreshCookieService } from '../auth/refresh-cookie.service';
import { LocationsService } from '../locations/locations.service';
import { MediaService } from '../media/media.service';
import { DeleteAccountDto } from './dto/delete-account.dto';
import { EditProfileDto } from './dto/edit-profile.dto';
import { UpdateUserSettingsDto } from './dto/update-user-settings.dto';
import { nextStepFor, toPublicUser } from './user.mapper';
import { UsersService } from './users.service';

@ApiTags('Users & Profile')
@ApiBearerAuth()
@Controller('users')
export class UsersController {
  constructor(
    private readonly users: UsersService,
    private readonly locations: LocationsService,
    private readonly media: MediaService,
    private readonly passwords: PasswordService,
    private readonly cookies: RefreshCookieService,
  ) {}

  @Get('profile')
  @ApiOperation({ summary: 'Get current user profile' })
  async getProfile(@CurrentUser() authUser: AuthUser) {
    const user = await this.users.findById(authUser.id);
    if (!user) throw new BadRequestException('User not found');
    return { user: toPublicUser(user), nextStep: nextStepFor(user) };
  }

  @Patch('profile')
  @ApiOperation({ summary: 'Update profile (fullName, phone, DOB, gender, city, avatar)' })
  @ApiResponse({ status: 200, description: 'Profile updated successfully' })
  async updateProfile(@CurrentUser() authUser: AuthUser, @Body() dto: EditProfileDto) {
    const user = await this.users.findById(authUser.id);
    if (!user) throw new BadRequestException('User not found');

    const updateData: Parameters<UsersService['updateProfile']>[1] = {};

    if (dto.fullName) updateData.fullName = dto.fullName;
    if (dto.gender) updateData.gender = dto.gender;

    if (dto.dateOfBirth) {
      const dob = parseIsoDate(dto.dateOfBirth);
      if (!dob) throw new BadRequestException('dateOfBirth must be a valid date (YYYY-MM-DD)');
      const age = ageInYears(dob);
      if (age < 13 || age > 100) throw new BadRequestException('Invalid date of birth');
      updateData.dateOfBirth = dob;
    }

    const country = (dto.countryCode || user.countryCode || 'PK').trim().toUpperCase();
    if (dto.cityId) {
      const city = await this.locations.findCity(dto.cityId);
      if (!city) {
        throw new BadRequestException({
          code: 'CITY_NOT_FOUND',
          message: 'City not found. Please fetch a valid cityId from GET /api/v1/locations/cities',
        });
      }
      if (!city.isActive) {
        throw new BadRequestException({
          code: 'CITY_INACTIVE',
          message: 'Selected city is currently inactive',
        });
      }
      if (city.countryCode.trim().toUpperCase() !== country) {
        throw new BadRequestException({
          code: 'CITY_COUNTRY_MISMATCH',
          message: `Selected city belongs to ${city.countryCode.trim()}, not ${country}`,
        });
      }
      updateData.cityId = city.id;
      updateData.countryCode = country;
    }

    if (dto.phone) {
      const phone = toE164(dto.phone, country);
      if (!phone) throw new BadRequestException('Phone number is invalid');
      updateData.phone = phone;
    }

    if (dto.avatarId !== undefined) {
      if (dto.avatarId === null) {
        await this.media.removeAvatar(user.id);
      } else {
        await this.media.setAvatar(user.id, dto.avatarId);
      }
    }

    const updated = await this.users.updateProfile(user.id, updateData);
    return {
      message: 'Profile updated successfully',
      user: toPublicUser(updated),
      nextStep: nextStepFor(updated),
    };
  }

  @AllowIncompleteProfile()
  @Get('settings')
  @ApiOperation({ summary: 'Get current user notification & communication settings' })
  @ApiResponse({ status: 200, description: 'Current user settings returned' })
  getSettings(@CurrentUser() authUser: AuthUser) {
    return this.users.getSettings(authUser.id);
  }

  @AllowIncompleteProfile()
  @Patch('settings')
  @ApiOperation({ summary: 'Update push notification and promotional email preferences' })
  @ApiResponse({ status: 200, description: 'User settings updated successfully' })
  updateSettings(@CurrentUser() authUser: AuthUser, @Body() dto: UpdateUserSettingsDto) {
    return this.users.updateSettings(authUser.id, dto);
  }

  @AllowIncompleteProfile()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Delete('me')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Delete account and all associated personal data (App Store & Play Store required)' })
  @ApiResponse({ status: 200, description: 'Account permanently deleted' })
  @ApiResponse({
    status: 409,
    description: 'Owner has active upcoming bookings that must be completed or cancelled before account deletion',
  })
  async deleteAccount(
    @CurrentUser() authUser: AuthUser,
    @Body() dto: DeleteAccountDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    if (authUser.role === Role.ADMIN) {
      throw new ForbiddenException({
        code: 'ADMIN_DELETE_FORBIDDEN',
        message: 'Admin accounts cannot be self-deleted',
      });
    }

    const user = await this.users.findById(authUser.id);
    if (!user) throw new BadRequestException('User not found');

    if (user.lockedUntil && user.lockedUntil > new Date()) {
      throw new HttpException(
        'Too many failed attempts. Please try again later.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    if (user.passwordHash) {
      if (!dto?.password) {
        throw new BadRequestException({
          code: 'PASSWORD_REQUIRED',
          message: 'Current password is required to delete your account',
        });
      }
      const ok = await this.passwords.verify(user.passwordHash, dto.password);
      if (!ok) {
        await this.users.registerFailedLogin(user.id);
        throw new BadRequestException({
          code: 'WRONG_PASSWORD',
          message: 'Current password is incorrect',
        });
      }
    }

    const { mediaKeys } = await this.users.deleteAccount(user.id);
    await this.media.deleteKeys(mediaKeys);
    if (this.cookies.isWeb(req)) this.cookies.clear(res);

    return { message: 'Account permanently deleted' };
  }
}

