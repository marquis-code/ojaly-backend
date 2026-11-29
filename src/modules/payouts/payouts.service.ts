import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { Business, BusinessDocument } from '../businesses/business.schema';
import { Booking, BookingDocument } from '../bookings/booking.schema';
import { WaitlistEntry, WaitlistDocument } from '../waitlist/waitlist.schema';
import { WalletLedgerEntry, WalletLedgerDocument } from './wallet-ledger.schema';
import { User, UserDocument } from '../users/user.schema';
import { WhatsappClientService } from '../whatsapp/whatsapp-client.service';
import { PaystackService } from '../payments/paystack.service';
import { WithdrawalRequest, WithdrawalDocument } from './withdrawal.schema';

@Injectable()
export class PayoutsService {
  constructor(
    @InjectModel(Business.name) private readonly businesses: Model<BusinessDocument>,
    @InjectModel(Booking.name) private readonly bookings: Model<BookingDocument>,
    @InjectModel(WithdrawalRequest.name) private readonly withdrawals: Model<WithdrawalDocument>,
    @InjectModel(WaitlistEntry.name) private readonly waitlists: Model<WaitlistDocument>,
    @InjectModel(WalletLedgerEntry.name) private readonly ledger: Model<WalletLedgerDocument>,
    @InjectModel(User.name) private readonly users: Model<UserDocument>,
    private readonly whatsapp: WhatsappClientService,
    private readonly paystack: PaystackService,
  ) {}

  async summary(businessId: string) {
    const [business, bookings, requests, paidWaitlist] = await Promise.all([
      this.businesses.findById(businessId).lean().exec(),
      this.bookings.find({ businessId, status: 'completed', paymentStatus: { $in: ['paid', 'deposit_paid'] } }).select('providerNetKobo amountPaidKobo bookingNumber completedAt').lean().exec(),
      this.withdrawals.find({ businessId }).sort({ createdAt: -1 }).limit(100).lean().exec(),
      this.waitlists.find({ businessId, paymentStatus: 'paid', status: { $nin: ['cancelled', 'booked'] } }).select('amountKobo refundedKobo').lean().exec(),
    ]);
    const earnedKobo = bookings.reduce((sum, booking) => sum + (booking.providerNetKobo || 0), 0);
    const reservedKobo = requests.filter((request) => ['pending', 'approved', 'processing', 'paid'].includes(request.status)).reduce((sum, request) => sum + request.amountKobo, 0);
    const paidKobo = requests.filter((request) => request.status === 'paid').reduce((sum, request) => sum + request.amountKobo, 0);
    const waitlistKobo = paidWaitlist.reduce((sum, entry) => sum + Math.max(0, (entry.amountKobo || 0) - (entry.refundedKobo || 0)), 0);
    const pendingKobo = requests.filter((request) => ['pending', 'approved', 'processing'].includes(request.status)).reduce((sum, request) => sum + request.amountKobo, 0);
    const account = business?.settlementAccounts?.find((item) => item.id === business.settlementPrimaryAccountId) || business?.settlementAccounts?.[0] || null;
    return {
      earnedKobo, availableKobo: Math.max(0, earnedKobo - reservedKobo), pendingKobo, paidKobo,
      completedBookings: bookings.length,
      waitlistKobo,
      waitlistCount: paidWaitlist.length,
      settlementAccount: account,
      ledger: await this.ledger.find({ businessId }).sort({ createdAt: -1 }).limit(100).lean().exec(),
      requests: requests.map((request) => this.view(request)),
    };
  }

  async request(businessId: string, userId: string, amountKobo: number, note = '') {
    if (amountKobo < 10000) throw new BadRequestException('Minimum withdrawal is ₦100.');
    const data = await this.summary(businessId);
    if (amountKobo > data.availableKobo) throw new BadRequestException('That amount is more than your available balance.');
    const account = data.settlementAccount;
    if (!account) throw new BadRequestException('Add a settlement bank account before requesting a withdrawal.');
    const request = await this.withdrawals.create({
      businessId, amountKobo, status: 'pending', bankName: account.bankName, bankCode: account.bankCode,
      accountNumber: account.accountNumber, accountName: account.accountName,
      note: note.slice(0, 500), requestedBy: userId,
    });
    await this.ledger.create({
      businessId, type: 'withdrawal_hold', direction: 'debit', amountKobo,
      description: `Withdrawal request · ${account.bankName} •••• ${account.accountNumber.slice(-4)}`,
      reference: String(request._id), balanceAfterKobo: Math.max(0, data.availableKobo - amountKobo),
    }).catch(() => undefined);
    const business = await this.businesses.findById(businessId).select('name whatsappNumber publicPhone').lean().exec();
    const vendorPhone = business?.whatsappNumber || business?.publicPhone;
    if (vendorPhone) {
      await this.whatsapp.sendTextDirect(businessId, vendorPhone, `💸 Withdrawal request received\n\nWe received your ${this.money(amountKobo)} withdrawal request.\nBank: ${account.bankName}\nAccount: •••• ${account.accountNumber.slice(-4)}\n\nOjaly admin will review it shortly. You will get another message when it is paid.`).catch(() => undefined);
    }
    const adminPhone = await this.adminPhone();
    if (adminPhone) {
      await this.whatsapp.sendTextDirect(businessId, adminPhone, `🔔 Withdrawal approval needed\n\n${business?.name || 'A vendor'} requested ${this.money(amountKobo)}.\nBank: ${account.bankName}\nAccount: ${account.accountName} · ${account.accountNumber}\nNote: ${note || 'None'}\n\nReview in Ojaly admin → Vendor withdrawals.`).catch(() => undefined);
    }
    return this.view(request);
  }

  async adminList() {
    const requests = await this.withdrawals.find({}).sort({ createdAt: -1 }).limit(200).lean().exec();
    const businesses = await this.businesses.find({ _id: { $in: requests.map((request) => request.businessId) } }).select('name slug').lean().exec();
    return requests.map((request) => ({ ...this.view(request), business: businesses.find((business) => String(business._id) === request.businessId) || null }));
  }

  async adminUpdate(actorId: string, id: string, status: 'approved' | 'paid' | 'rejected', adminNote = '', reference?: string) {
    const request = await this.withdrawals.findOneAndUpdate(
      { _id: id },
      { $set: { status, adminNote: adminNote.slice(0, 1000), reference: reference || null, processedBy: actorId, processedAt: new Date() } },
      { new: true },
    ).lean().exec();
    if (!request) throw new NotFoundException('Withdrawal request not found.');
    await this.ledger.create({
      businessId: request.businessId,
      type: status === 'paid' ? 'withdrawal_paid' : status === 'rejected' ? 'withdrawal_reversed' : 'withdrawal_approved',
      direction: status === 'rejected' ? 'credit' : 'debit',
      amountKobo: request.amountKobo,
      description: status === 'paid' ? `Withdrawal paid · ${request.bankName} •••• ${request.accountNumber.slice(-4)}` : status === 'rejected' ? 'Withdrawal rejected — funds returned to available balance' : 'Withdrawal approved — awaiting transfer',
      reference: String(request._id), balanceAfterKobo: 0,
    }).catch(() => undefined);
    const business = await this.businesses.findById(request.businessId).select('name whatsappNumber publicPhone').lean().exec();
    const vendorPhone = business?.whatsappNumber || business?.publicPhone;
    if (vendorPhone) {
      const message = status === 'paid'
        ? `✅ Withdrawal paid\n\n${this.money(request.amountKobo)} has been sent to your ${request.bankName} account ending ${request.accountNumber.slice(-4)}.${reference ? `\nReference: ${reference}` : ''}\n\nThank you for using Ojaly.`
        : status === 'approved'
          ? `✅ Withdrawal approved\n\nYour ${this.money(request.amountKobo)} withdrawal has been approved. We will notify you once the transfer is complete.`
          : `⚠️ Withdrawal rejected\n\nYour ${this.money(request.amountKobo)} request could not be processed. ${adminNote || ''}`;
      await this.whatsapp.sendTextDirect(request.businessId, vendorPhone, message).catch(() => undefined);
    }
    const adminPhone = await this.adminPhone();
    if (adminPhone && status === 'paid') {
      await this.whatsapp.sendTextDirect(request.businessId, adminPhone, `✅ Vendor payout completed\n\n${business?.name || 'Vendor'} · ${this.money(request.amountKobo)}${reference ? ` · Ref: ${reference}` : ''}`).catch(() => undefined);
    }
    return this.view(request);
  }

  async payWithPaystack(actorId: string, id: string) {
    const request = await this.withdrawals.findOne({ _id: id }).exec();
    if (!request) throw new NotFoundException('Withdrawal request not found.');
    if (!['pending', 'approved'].includes(request.status)) throw new BadRequestException('This withdrawal is not awaiting a payout.');
    if (!this.paystack.isConfigured) throw new BadRequestException('Paystack is not configured. Use manual payout instead.');
    const recipient = await this.paystack.createTransferRecipient({
      name: request.accountName, accountNumber: request.accountNumber, bankCode: request.bankCode,
    });
    const reference = `OJALY-WDR-${Date.now()}-${Math.random().toString(16).slice(2, 8).toUpperCase()}`;
    const transfer = await this.paystack.initiateTransfer({
      amountKobo: request.amountKobo, recipient: recipient.recipientCode,
      reason: `Ojaly vendor withdrawal ${request._id.toString()}`, reference,
    });
    const paid = transfer.status === 'success';
    await this.withdrawals.updateOne({ _id: id }, { $set: {
      status: paid ? 'paid' : 'processing', payoutMode: 'automated', reference,
      transferCode: transfer.transferCode, transferStatus: transfer.status,
      processedBy: actorId, processedAt: paid ? new Date() : null,
    } }).exec();
    await this.recordStatus(request, paid ? 'paid' : 'processing', reference);
    return { ...this.view(request), status: paid ? 'paid' : 'processing', reference, transferStatus: transfer.status, transferCode: transfer.transferCode };
  }

  async verifyAutomated(id: string) {
    const request = await this.withdrawals.findById(id).exec();
    if (!request) throw new NotFoundException('Withdrawal request not found.');
    if (request.payoutMode !== 'automated' || !request.reference) throw new BadRequestException('This is not an automated Paystack payout.');
    const transfer = await this.paystack.verifyTransfer(request.reference);
    if (!transfer) throw new BadRequestException('Could not verify this Paystack transfer.');
    const paid = transfer.status === 'success';
    await this.withdrawals.updateOne({ _id: id }, { $set: {
      status: paid ? 'paid' : 'processing', transferStatus: transfer.status, transferCode: transfer.transferCode,
      processedAt: paid ? new Date() : request.processedAt,
    } }).exec();
    if (paid) await this.recordStatus(request, 'paid', request.reference);
    return { ...this.view(request), status: paid ? 'paid' : 'processing', transferStatus: transfer.status };
  }

  private async recordStatus(request: WithdrawalDocument, status: 'paid' | 'processing', reference: string | null) {
    await this.ledger.create({
      businessId: request.businessId, type: status === 'paid' ? 'withdrawal_paid' : 'withdrawal_processing',
      direction: 'debit', amountKobo: request.amountKobo,
      description: status === 'paid' ? `Automated Paystack payout · ${request.bankName} •••• ${request.accountNumber.slice(-4)}` : 'Automated payout submitted to Paystack — awaiting confirmation',
      reference: String(request._id), balanceAfterKobo: 0,
    }).catch(() => undefined);
    const business = await this.businesses.findById(request.businessId).select('name whatsappNumber publicPhone').lean().exec();
    const phone = business?.whatsappNumber || business?.publicPhone;
    if (phone) {
      const message = status === 'paid'
        ? `✅ Withdrawal paid\n\n${this.money(request.amountKobo)} has been sent to your ${request.bankName} account ending ${request.accountNumber.slice(-4)}.\n\nThank you for using Ojaly.`
        : `⏳ Payout submitted\n\nYour ${this.money(request.amountKobo)} withdrawal is processing through Paystack. We will confirm once the bank transfer completes.`;
      await this.whatsapp.sendTextDirect(request.businessId, phone, message).catch(() => undefined);
    }
  }

  private money(kobo: number) { return new Intl.NumberFormat('en-NG', { style: 'currency', currency: 'NGN', maximumFractionDigits: 0 }).format((kobo || 0) / 100); }

  private async adminPhone(): Promise<string | null> {
    const admin = await this.users.findOne({ platformRole: 'super_admin', phone: { $nin: [null, ''] } }).select('phone').lean().exec();
    return admin?.phone || null;
  }

  private view(request: WithdrawalRequest & { _id: unknown }) {
    return {
      id: String(request._id), businessId: request.businessId, amountKobo: request.amountKobo,
      status: request.status, bankName: request.bankName, accountNumber: request.accountNumber,
      accountName: request.accountName, note: request.note, adminNote: request.adminNote,
      reference: request.reference, payoutMode: request.payoutMode || 'manual', transferStatus: request.transferStatus || null, createdAt: (request as { createdAt?: Date }).createdAt,
      processedAt: request.processedAt,
    };
  }
}
