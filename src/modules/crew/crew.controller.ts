import { Body, Controller, Get, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { IsOptional, IsString, MaxLength } from 'class-validator';
import { CurrentBusiness } from '../../common/decorators/auth.decorators';
import { SkipTenant } from '../../common/decorators/skip-tenant.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { CrewService } from './crew.service';

class CheckinDto {
  @IsString() bookingId: string;
  @IsString() @IsOptional() partnerProviderId?: string;
  @IsString() @IsOptional() @MaxLength(300) note?: string;
}

@ApiTags('Crew portal')
@Public()
@SkipTenant()
@Controller('crew')
export class PublicCrewController {
  constructor(private readonly crew: CrewService) {}
  @Get(':token') portal(@Param('token') token: string, @Query('date') date?: string) { return this.crew.portal(token, date); }
  @Post(':token/checkin') checkin(@Param('token') token: string, @Body() dto: CheckinDto) { return this.crew.checkin(token, dto); }
}

@ApiTags('Crew check-ins')
@Controller('crew-checkins')
export class CrewController {
  constructor(private readonly crew: CrewService) {}
  @Get() list(@CurrentBusiness() businessId: string, @Query('date') date?: string) { return this.crew.list(businessId, date); }
  @Patch(':id') update(@CurrentBusiness() businessId: string, @Param('id') id: string, @Body() body: { status: 'approved' | 'rejected' }) { return this.crew.setStatus(businessId, id, body.status); }
}
