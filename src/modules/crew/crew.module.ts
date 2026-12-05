import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { Business, BusinessSchema } from '../businesses/business.schema';
import { Booking, BookingSchema } from '../bookings/booking.schema';
import { Provider, ProviderSchema } from '../providers/provider.schema';
import { CrewCheckin, CrewCheckinSchema } from './crew-checkin.schema';
import { CrewController, PublicCrewController } from './crew.controller';
import { CrewService } from './crew.service';
@Module({
  imports: [MongooseModule.forFeature([
    { name: Provider.name, schema: ProviderSchema },
    { name: Business.name, schema: BusinessSchema },
    { name: Booking.name, schema: BookingSchema },
    { name: CrewCheckin.name, schema: CrewCheckinSchema },
  ])],
  controllers: [PublicCrewController, CrewController],
  providers: [CrewService],
})
export class CrewModule {}
