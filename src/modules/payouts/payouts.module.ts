import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { Business, BusinessSchema } from '../businesses/business.schema';
import { Booking, BookingSchema } from '../bookings/booking.schema';
import { WaitlistEntry, WaitlistSchema } from '../waitlist/waitlist.schema';
import { WithdrawalRequest, WithdrawalSchema } from './withdrawal.schema';
import { WalletLedgerEntry, WalletLedgerSchema } from './wallet-ledger.schema';
import { User, UserSchema } from '../users/user.schema';
import { AdminPayoutsController, PayoutsController } from './payouts.controller';
import { WhatsappModule } from '../whatsapp/whatsapp.module';
import { PaymentsModule } from '../payments/payments.module';
import { PayoutsService } from './payouts.service';
@Module({
  imports: [WhatsappModule, PaymentsModule, MongooseModule.forFeature([
    { name: Business.name, schema: BusinessSchema },
    { name: Booking.name, schema: BookingSchema },
    { name: WaitlistEntry.name, schema: WaitlistSchema },
    { name: WalletLedgerEntry.name, schema: WalletLedgerSchema },
    { name: User.name, schema: UserSchema },
    { name: WithdrawalRequest.name, schema: WithdrawalSchema },
  ])],
  controllers: [PayoutsController, AdminPayoutsController],
  providers: [PayoutsService],
})
export class PayoutsModule {}
