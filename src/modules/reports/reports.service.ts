import { BadRequestException, Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import PDFDocument from 'pdfkit';
import { Sale, SaleDocument } from '../sales/sale.schema';
import { Expense, ExpenseDocument } from '../expenses/expense.schema';
import { Product, ProductDocument } from '../products/product.schema';
import { Debt, DebtDocument } from '../debts/debt.schema';
import { Customer, CustomerDocument } from '../customers/customer.schema';
import { Business, BusinessDocument } from '../businesses/business.schema';
import { StorefrontVisit, StorefrontVisitDocument } from '../analytics/storefront-visit.schema';
import { Booking, BookingDocument } from '../bookings/booking.schema';
import { PlansService } from '../plans/plans.service';
import { resolveDateRange, humanRangeLabel, DateRangePreset } from '../../common/utils/dates';
import { formatNaira, percentChange } from '../../common/utils/money';
import { ReportQueryDto } from './dto/report.dto';
import { OJALY_LOGO_LIGHT_BASE64 } from './brand-logo';

interface PeriodTotals {
  revenueKobo: number;
  cogsKobo: number;
  expensesKobo: number;
  grossProfitKobo: number;
  profitKobo: number;
  salesCount: number;
}

@Injectable()
export class ReportsService {
  constructor(
    @InjectModel(Sale.name) private readonly sales: Model<SaleDocument>,
    @InjectModel(Expense.name) private readonly expenses: Model<ExpenseDocument>,
    @InjectModel(Product.name) private readonly products: Model<ProductDocument>,
    @InjectModel(Debt.name) private readonly debts: Model<DebtDocument>,
    @InjectModel(Customer.name) private readonly customers: Model<CustomerDocument>,
    @InjectModel(Business.name) private readonly businesses: Model<BusinessDocument>,
    @InjectModel(StorefrontVisit.name) private readonly visits: Model<StorefrontVisitDocument>,
    @InjectModel(Booking.name) private readonly bookingsModel: Model<BookingDocument>,
    private readonly plans: PlansService,
  ) {}

  async dashboard(businessId: string, query: ReportQueryDto) {
    const preset = (query.range || 'month') as DateRangePreset;
    if (preset === 'custom' && (!query.from || !query.to)) {
      throw new BadRequestException('Choose a start and end date.');
    }
    const range = resolveDateRange(preset, query.from, query.to);
    const business = await this.businesses.findById(businessId).lean().exec();
    if (!business) throw new BadRequestException('Business not found.');

    const [totals, previous, expensesByCategory, chart, bestSellers, debts, stock, customersCount, recentSales, newCustomers] =
      await Promise.all([
        this.periodTotals(businessId, range.from, range.to),
        this.periodTotals(businessId, range.previousFrom, range.previousTo),
        this.expensesByCategory(businessId, range.from, range.to),
        this.chart(businessId, range.from, range.to),
        this.bestSellers(businessId, range.from, range.to),
        this.debtTotals(businessId),
        this.stockTotals(businessId),
        this.customers.countDocuments({ businessId }).exec(),
        this.sales.find({ businessId }).sort({ soldAt: -1 }).limit(5).lean().exec(),
        this.customers.countDocuments({ businessId, createdAt: { $gte: range.from, $lte: range.to } }).exec(),
      ]);

    const slowMovers = await this.slowMovers(businessId);
    const margin = totals.revenueKobo > 0 ? Math.round((totals.profitKobo / totals.revenueKobo) * 1000) / 10 : 0;
    const planInfo = await this.plans.getPlanForBusiness(businessId);
    const comparison = {
      revenuePercent: percentChange(totals.revenueKobo, previous.revenueKobo),
      profitPercent: percentChange(totals.profitKobo, previous.profitKobo),
      expensesPercent: percentChange(totals.expensesKobo, previous.expensesKobo),
      salesPercent: percentChange(totals.salesCount, previous.salesCount),
    };
    return {
      range: {
        preset,
        from: range.from,
        to: range.to,
        label: range.label,
        human: humanRangeLabel(range),
        previousFrom: range.previousFrom,
        previousTo: range.previousTo,
      },
      summary: {
        ...totals,
        profitMargin: margin,
        comparison,
      },
      previousSummary: previous,
      expensesByCategory,
      chart,
      bestSellers,
      slowMovers,
      debts,
      stock,
      customers: { total: customersCount, new: newCustomers },
      recentSales,
      insights: this.buildInsights({ totals, previous, comparison, debts, stock, bestSellers, businessName: business.name, rangeLabel: range.label }),
      capabilities: {
        advancedReports: planInfo.entitlements.advancedReports,
        csvExport: planInfo.entitlements.csvExport,
        pdfExport: planInfo.entitlements.pdfExport,
        planName: planInfo.plan.name,
      },
    };
  }

  async exportCsv(businessId: string, query: ReportQueryDto): Promise<{ filename: string; csv: string }> {
    await this.plans.assertFeature(businessId, 'csvExport');
    const data = await this.exportData(businessId, query);
    const escape = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const lines: string[] = [];
    lines.push('OJALY BUSINESS REPORT');
    lines.push(`${escape(data.business.name)},${escape(data.rangeLabel)}`);
    lines.push('');
    lines.push('SUMMARY');
    lines.push('Metric,Amount (NGN)');
    lines.push(`Revenue,${(data.summary.revenueKobo / 100).toFixed(2)}`);
    lines.push(`Cost of goods,${(data.summary.cogsKobo / 100).toFixed(2)}`);
    lines.push(`Expenses,${(data.summary.expensesKobo / 100).toFixed(2)}`);
    lines.push(`Gross profit,${(data.summary.grossProfitKobo / 100).toFixed(2)}`);
    lines.push(`Net profit,${(data.summary.profitKobo / 100).toFixed(2)}`);
    lines.push(`Sales count,${data.summary.salesCount}`);
    lines.push('');
    lines.push('SALES');
    lines.push('Sale number,Date,Customer,Items,Revenue (NGN),Cost (NGN),Profit (NGN),Payment status');
    for (const s of data.sales) {
      lines.push([
        s.saleNumber,
        new Date(s.soldAt).toISOString(),
        s.customerName,
        s.items.map((i) => `${i.quantity}x ${i.name}`).join(' | '),
        (s.totalKobo / 100).toFixed(2),
        (s.costKobo / 100).toFixed(2),
        (s.grossProfitKobo / 100).toFixed(2),
        s.paymentStatus,
      ].map(escape).join(','));
    }
    lines.push('');
    lines.push('EXPENSES');
    lines.push('Date,Category,Description,Amount (NGN)');
    for (const e of data.expenses) {
      lines.push([new Date(e.date).toISOString().slice(0, 10), e.category, e.notes, (e.amountKobo / 100).toFixed(2)].map(escape).join(','));
    }
    lines.push('');
    lines.push('BEST SELLERS');
    lines.push('Product,Units sold,Revenue (NGN)');
    for (const b of data.bestSellers) {
      lines.push([b.name, b.quantity, (b.revenueKobo / 100).toFixed(2)].map(escape).join(','));
    }
    return { filename: `ojaly-report-${new Date().toISOString().slice(0, 10)}.csv`, csv: lines.join('\n') };
  }

  async exportPdf(businessId: string, query: ReportQueryDto): Promise<Buffer> {
    await this.plans.assertFeature(businessId, 'pdfExport');
    const data = await this.exportData(businessId, query);
    const businessLogo = await this.fetchImage(data.business.logoUrl);
    const brandLogo = Buffer.from(OJALY_LOGO_LIGHT_BASE64, 'base64');
    return new Promise((resolve, reject) => {
      const doc = new PDFDocument({ size: 'A4', margin: 40, bufferPages: true });
      const chunks: Buffer[] = [];
      doc.on('data', (c: Buffer) => chunks.push(c));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);
      const W = doc.page.width;
      const ink = '#06231A'; const deep = '#0B3D2E'; const orange = '#FF5A1F'; const green = '#0B8A5A';
      const cream = '#FBF7EF'; const muted = '#5F6B64'; const line = '#E2DDD2'; const soft = '#F4F1E8';
      const margin = 40; const contentW = W - margin * 2;
      const money = (value: number) => formatNaira(value || 0).replace('₦', 'NGN ');
      const summary = data.summary;
      const traffic = data.traffic;
      const avgSale = summary.salesCount ? Math.round(summary.revenueKobo / summary.salesCount) : 0;
      const days = new Map<string, number>();
      for (const sale of data.sales) {
        const key = new Date(sale.soldAt).toLocaleDateString('en-CA', { timeZone: 'Africa/Lagos' });
        days.set(key, (days.get(key) || 0) + (sale.totalKobo || 0));
      }
      const bestDay = [...days.entries()].sort((a, b) => b[1] - a[1])[0];
      const topService = data.bestSellers[0];
      const topShare = topService && summary.revenueKobo ? Math.round((topService.revenueKobo / summary.revenueKobo) * 100) : 0;
      const actions: string[] = [];
      if (traffic.visitors > 0 && traffic.conversionPercent < 5) actions.push(`Turn storefront visitors into customers. Only ${traffic.conversionPercent}% of unique visitors booked — make the booking button and next step impossible to miss.`);
      if (summary.salesCount > 0 && summary.expensesKobo === 0) actions.push('Record operating expenses before treating net profit as final. The current profit figure may be overstated.');
      if (topService) actions.push(`Put ${topService.name} in your next WhatsApp status. It generated ${money(topService.revenueKobo)} — ${topShare}% of revenue.`);
      if (summary.salesCount > 0) actions.push('Ask your three most recent customers for a review. Reviews are the cheapest way to turn the next visitor into a booking.');
      const actionItems = actions.slice(0, 3);
      const text = (value: string) => value.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());

      // PAGE 1 — cover, performance and service mix
      doc.rect(0, 0, W, 154).fill(ink);
      doc.rect(0, 150, W, 4).fill(orange);
      try { doc.image(brandLogo, margin, 30, { height: 25 }); } catch { doc.fillColor(cream).font('Helvetica-Bold').fontSize(20).text('ojaly.', margin, 28); }
      doc.fillColor('#A8C0B4').font('Helvetica').fontSize(7.5).text('BUSINESS REPORT', margin, 63, { characterSpacing: 1.5 });
      const logoSize = 58; const logoX = W - margin - logoSize; const logoY = 28;
      doc.roundedRect(logoX, logoY, logoSize, logoSize, 12).fill('#FFFFFF');
      if (businessLogo) {
        doc.save(); doc.roundedRect(logoX + 4, logoY + 4, logoSize - 8, logoSize - 8, 9).clip();
        try { doc.image(businessLogo, logoX + 4, logoY + 4, { fit: [logoSize - 8, logoSize - 8], align: 'center', valign: 'center' }); } catch { /* ignore */ }
        doc.restore();
      }
      if (!businessLogo) doc.fillColor(deep).font('Helvetica-Bold').fontSize(18).text(data.business.name.slice(0, 2).toUpperCase(), logoX, logoY + 20, { width: logoSize, align: 'center' });
      doc.fillColor('#FFFFFF').font('Helvetica-Bold').fontSize(18).text(data.business.name, margin, 96, { width: contentW, align: 'right', ellipsis: true });
      doc.fillColor('#A8C0B4').font('Helvetica').fontSize(8.5).text(data.rangeLabel, margin, 120, { width: contentW, align: 'right' });

      const narrative = summary.salesCount
        ? `${data.business.name} completed ${summary.salesCount} sale${summary.salesCount === 1 ? '' : 's'} in ${data.rangeLabel}, generating ${money(summary.revenueKobo)} in revenue and ${money(summary.profitKobo)} in net profit. This is the operating picture behind the business — not just a sales total.`
        : `${data.business.name} has no completed sales recorded for ${data.rangeLabel}. This report is ready to update as soon as the first sale is recorded.`;
      doc.fillColor(orange).font('Helvetica-Bold').fontSize(7).text('EXECUTIVE SUMMARY', margin, 177, { characterSpacing: 1.2 });
      doc.fillColor(ink).font('Helvetica-Bold').fontSize(17).text(summary.salesCount ? 'The business, in one clear view.' : 'Waiting for the first sale.', margin, 194, { width: contentW });
      doc.fillColor(muted).font('Helvetica').fontSize(9).text(narrative, margin, 221, { width: contentW, lineGap: 3 });

      const cards = [
        ['REVENUE', money(summary.revenueKobo), ink],
        ['NET PROFIT', money(summary.profitKobo), summary.profitKobo >= 0 ? green : '#B42318'],
        ['EXPENSES', money(summary.expensesKobo), ink],
        ['COMPLETED SALES', String(summary.salesCount), ink],
      ];
      const cardW = (contentW - 18) / 4; const cardY = 268;
      cards.forEach(([label, value, color], i) => {
        const x = margin + i * (cardW + 6);
        doc.roundedRect(x, cardY, cardW, 76, 10).fill('#FFFFFF').lineWidth(0.6).strokeColor(line).stroke();
        doc.fillColor(muted).font('Helvetica-Bold').fontSize(6.5).text(label, x + 12, cardY + 13, { characterSpacing: 0.8 });
        doc.fillColor(color).font('Helvetica-Bold').fontSize(cardW > 120 ? 16 : 13).text(value, x + 12, cardY + 33, { width: cardW - 24, ellipsis: true });
      });

      // Revenue trend
      doc.fillColor(orange).font('Helvetica-Bold').fontSize(7).text('REVENUE TREND', margin, 370, { characterSpacing: 1.2 });
      doc.fillColor(muted).font('Helvetica').fontSize(8).text('Daily completed sales in this period', margin + 92, 370);
      const chartTop = 392; const chartBottom = 485; const chartW = contentW;
      doc.moveTo(margin, chartBottom).lineTo(W - margin, chartBottom).lineWidth(0.7).strokeColor(line).stroke();
      const chartDays = [...days.entries()].sort((a, b) => a[0].localeCompare(b[0])).slice(-14);
      const maxDay = Math.max(1, ...chartDays.map(([, value]) => value));
      if (chartDays.length) {
        const slot = chartW / chartDays.length; const barW = Math.min(24, slot * 0.58);
        chartDays.forEach(([day, value], i) => {
          const h = Math.max(4, (value / maxDay) * (chartBottom - chartTop - 14));
          const x = margin + i * slot + (slot - barW) / 2;
          doc.roundedRect(x, chartBottom - h, barW, h, 3).fill(i === chartDays.length - 1 ? orange : '#DDEBE2');
          if (i === 0 || i === chartDays.length - 1) doc.fillColor(muted).font('Helvetica').fontSize(6.5).text(new Date(`${day}T12:00:00`).toLocaleDateString('en-NG', { day: 'numeric', month: 'short' }), x - 8, chartBottom + 6, { width: barW + 16, align: 'center' });
        });
        doc.fillColor(ink).font('Helvetica-Bold').fontSize(8).text(`Peak day ${money(maxDay)}`, W - margin - 110, chartTop, { width: 110, align: 'right' });
      } else {
        doc.fillColor(muted).font('Helvetica').fontSize(9).text('No completed sales in this period.', margin + 12, chartTop + 28);
      }

      // Service mix with visual bars
      const mixY = 520;
      doc.fillColor(ink).font('Helvetica-Bold').fontSize(12).text('Where the money came from', margin, mixY);
      doc.fillColor(muted).font('Helvetica').fontSize(7.5).text('SERVICE MIX BY REVENUE', margin, mixY + 17, { characterSpacing: 0.8 });
      let mixRow = mixY + 34;
      const maxServiceRevenue = Math.max(1, ...data.bestSellers.map((item) => item.revenueKobo));
      data.bestSellers.slice(0, 5).forEach((item) => {
        doc.fillColor(ink).font('Helvetica').fontSize(8.5).text(item.name, margin, mixRow, { width: 245, ellipsis: true });
        doc.fillColor(muted).font('Helvetica').fontSize(7).text(`${item.quantity} sold`, margin + 255, mixRow + 1, { width: 60 });
        doc.roundedRect(margin + 320, mixRow + 1, 125, 7, 3).fill('#EDE7DA');
        doc.roundedRect(margin + 320, mixRow + 1, Math.max(4, (item.revenueKobo / maxServiceRevenue) * 125), 7, 3).fill(orange);
        doc.fillColor(ink).font('Helvetica-Bold').fontSize(7.5).text(money(item.revenueKobo), W - margin - 90, mixRow, { width: 90, align: 'right' });
        mixRow += 20;
      });
      if (!data.bestSellers.length) doc.fillColor(muted).font('Helvetica').fontSize(8.5).text('No service sales recorded in this period.', margin, mixRow);

      // Fact strip
      const factsY = 648;
      doc.moveTo(margin, factsY).lineTo(W - margin, factsY).lineWidth(0.7).strokeColor(line).stroke();
      const facts = [
        ['AVERAGE SALE', money(avgSale)],
        ['BEST SALES DAY', bestDay ? new Date(`${bestDay[0]}T12:00:00`).toLocaleDateString('en-NG', { day: 'numeric', month: 'short' }) : '—'],
        ['TOP SERVICE SHARE', `${topShare}%`],
      ];
      facts.forEach(([label, value], i) => {
        const x = margin + i * (contentW / 3);
        doc.fillColor(muted).font('Helvetica-Bold').fontSize(6.5).text(label, x, factsY + 12, { characterSpacing: 0.7 });
        doc.fillColor(ink).font('Helvetica-Bold').fontSize(12).text(value, x, factsY + 27, { width: contentW / 3 - 10 });
      });

      doc.fillColor(muted).font('Helvetica').fontSize(6.5).text('Revenue is recognized from completed sales recorded in Ojaly. NGN amounts exclude no recorded expense unless stated.', margin, 735, { width: contentW });
      doc.moveTo(margin, 750).lineTo(W - margin, 750).lineWidth(0.7).strokeColor(line).stroke();
      doc.fillColor(muted).font('Helvetica').fontSize(6.5).text(`${data.business.name}  ·  ${data.rangeLabel}`, margin, 760);
      doc.text('Powered by Ojaly  ·  ojaly.org', margin, 760, { width: contentW, align: 'right' });
      doc.fillColor('#A8C0B4').font('Helvetica').fontSize(6).text('01 / 03', margin, 772, { width: contentW, align: 'right' });

      // PAGE 2 — storefront, customer pulse and decisions
      doc.addPage();
      doc.rect(0, 0, W, 52).fill(ink);
      doc.fillColor(cream).font('Helvetica-Bold').fontSize(13).text('ojaly.', margin, 18);
      doc.fillColor('#A8C0B4').font('Helvetica').fontSize(7).text('BUSINESS REPORT', W - margin - 120, 23, { width: 120, align: 'right' });
      doc.fillColor(orange).font('Helvetica-Bold').fontSize(7).text('DIGITAL STOREFRONT', margin, 78, { characterSpacing: 1.2 });
      doc.fillColor(ink).font('Helvetica-Bold').fontSize(22).text('The people behind the numbers.', margin, 95);
      doc.fillColor(muted).font('Helvetica').fontSize(9).text('How many people found the business online — and how many became customers.', margin, 124, { width: contentW });

      const trafficCards = [
        ['UNIQUE VISITORS', traffic.visitors.toLocaleString()],
        ['PAGE VISITS', traffic.pageViews.toLocaleString()],
        ['STOREFRONT BOOKINGS', traffic.bookings.toLocaleString()],
        ['CONVERSION', `${traffic.conversionPercent}%`],
      ];
      trafficCards.forEach(([label, value], i) => {
        const w = (contentW - 18) / 4; const x = margin + i * (w + 6); const y = 158;
        doc.roundedRect(x, y, w, 72, 10).fill(i === 3 ? '#E8D26A' : soft);
        doc.fillColor(muted).font('Helvetica-Bold').fontSize(6.3).text(label, x + 11, y + 12, { characterSpacing: 0.5, width: w - 22 });
        doc.fillColor(ink).font('Helvetica-Bold').fontSize(19).text(value, x + 11, y + 32, { width: w - 22 });
      });

      // Funnel visual
      doc.fillColor(ink).font('Helvetica-Bold').fontSize(12).text('From visit to booking', margin, 258);
      const funnel = [
        ['Visitors', traffic.visitors, '#DDEBE2'],
        ['Page visits', traffic.pageViews, '#B9DCC7'],
        ['Bookings', traffic.bookings, orange],
      ];
      const maxFunnel = Math.max(1, ...funnel.map(([, value]) => Number(value)));
      funnel.forEach(([label, value, color], i) => {
        const y = 282 + i * 39;
        doc.fillColor(muted).font('Helvetica').fontSize(8).text(String(label), margin, y + 4, { width: 75 });
        doc.roundedRect(margin + 82, y, Math.max(8, (Number(value) / maxFunnel) * 310), 18, 5).fill(color as string);
        doc.fillColor(ink).font('Helvetica-Bold').fontSize(8).text(String(value), margin + 400, y + 4);
        if (i < 2) doc.fillColor(muted).font('Helvetica').fontSize(7).text('→', margin + 82 + Math.max(8, (Number(value) / maxFunnel) * 310) + 8, y + 5);
      });
      doc.fillColor(muted).font('Helvetica').fontSize(7.5).text(`${traffic.conversionPercent}% of unique visitors became a storefront booking.`, margin, 405);

      // Sources and pages
      doc.fillColor(ink).font('Helvetica-Bold').fontSize(9).text('Top traffic sources', margin, 440);
      let sy = 460;
      traffic.sources.slice(0, 4).forEach((source) => {
        doc.fillColor(ink).font('Helvetica').fontSize(7.5).text(text(source.key), margin, sy, { width: 170, ellipsis: true });
        doc.roundedRect(margin + 180, sy + 1, 100, 6, 3).fill('#EDE7DA');
        doc.roundedRect(margin + 180, sy + 1, Math.max(3, (source.visits / Math.max(1, traffic.pageViews)) * 100), 6, 3).fill(orange);
        doc.fillColor(muted).font('Helvetica').fontSize(7).text(`${source.visitors} visitors`, margin + 290, sy, { width: 80 });
        sy += 18;
      });
      if (!traffic.sources.length) doc.fillColor(muted).font('Helvetica').fontSize(7.5).text('No traffic sources recorded yet.', margin, sy);

      doc.fillColor(ink).font('Helvetica-Bold').fontSize(9).text('Most visited pages', W / 2 + 10, 440);
      let py = 460;
      traffic.pages.slice(0, 4).forEach((page) => {
        doc.fillColor(muted).font('Helvetica').fontSize(7).text(page.key.replace(/^\/s\/[^/]+/, '') || '/', W / 2 + 10, py, { width: 170, ellipsis: true });
        doc.fillColor(ink).font('Helvetica-Bold').fontSize(7).text(`${page.visitors}`, W - margin - 40, py, { width: 40, align: 'right' });
        py += 18;
      });
      if (!traffic.pages.length) doc.fillColor(muted).font('Helvetica').fontSize(7.5).text('No page data yet.', W / 2 + 10, py);

      // Action cards
      doc.fillColor(orange).font('Helvetica-Bold').fontSize(7).text('WHAT TO DO NEXT', margin, 540, { characterSpacing: 1.2 });
      const actionList = actionItems.length ? actionItems : ['Keep recording completed sales and expenses so this report becomes a stronger decision tool.'];
      actionList.forEach((item, i) => {
        const y = 558 + i * 46;
        doc.roundedRect(margin, y, contentW, 38, 7).fill('#FFFFFF').lineWidth(0.6).strokeColor(line).stroke();
        doc.roundedRect(margin, y, 4, 38, 2).fill(orange);
        doc.fillColor(ink).font('Helvetica').fontSize(8).text(`${i + 1}. ${item}`, margin + 15, y + 11, { width: contentW - 28, height: 22, ellipsis: true });
      });

      doc.fillColor(muted).font('Helvetica').fontSize(6.5).text('Storefront traffic counts unique devices; bots and link-preview crawlers are excluded.', margin, 735, { width: contentW });
      doc.moveTo(margin, 750).lineTo(W - margin, 750).lineWidth(0.7).strokeColor(line).stroke();
      doc.fillColor(muted).font('Helvetica').fontSize(6.5).text(`${data.business.name}  ·  ${data.rangeLabel}`, margin, 760);
      doc.text('Powered by Ojaly  ·  ojaly.org', margin, 760, { width: contentW, align: 'right' });
      doc.fillColor('#A8C0B4').font('Helvetica').fontSize(6).text('02 / 03', margin, 772, { width: contentW, align: 'right' });

      // PAGE 3 — sales ledger and operating costs
      doc.addPage();
      doc.rect(0, 0, W, 52).fill(ink);
      doc.fillColor(cream).font('Helvetica-Bold').fontSize(13).text('ojaly.', margin, 18);
      doc.fillColor('#A8C0B4').font('Helvetica').fontSize(7).text('BUSINESS REPORT', W - margin - 120, 23, { width: 120, align: 'right' });
      doc.fillColor(ink).font('Helvetica-Bold').fontSize(22).text('Every sale, in the open.', margin, 78);
      doc.fillColor(muted).font('Helvetica').fontSize(9).text(`Completed sales and recorded costs for ${data.rangeLabel}.`, margin, 107);
      doc.fillColor(muted).font('Helvetica-Bold').fontSize(7).text('DATE', margin, 138);
      doc.text('CUSTOMER', margin + 50, 138);
      doc.text('REFERENCE', W - margin - 160, 138, { width: 100, align: 'right' });
      doc.text('AMOUNT', W - margin - 55, 138, { width: 55, align: 'right' });
      doc.moveTo(margin, 150).lineTo(W - margin, 150).lineWidth(0.7).strokeColor(line).stroke();
      let rowY = 160;
      const sales = data.sales.slice().sort((a, b) => new Date(b.soldAt).getTime() - new Date(a.soldAt).getTime()).slice(0, 15);
      sales.forEach((sale) => {
        doc.fillColor(muted).font('Helvetica').fontSize(7.5).text(new Date(sale.soldAt).toLocaleDateString('en-NG', { day: 'numeric', month: 'short' }), margin, rowY, { width: 45 });
        doc.fillColor(ink).font('Helvetica').fontSize(8).text(sale.customerName || 'Customer', margin + 50, rowY, { width: 240, ellipsis: true });
        doc.fillColor(muted).font('Helvetica').fontSize(7).text(sale.saleNumber || '—', W - margin - 160, rowY, { width: 100, align: 'right' });
        doc.fillColor(ink).font('Helvetica-Bold').fontSize(8).text(money(sale.totalKobo), W - margin - 55, rowY, { width: 55, align: 'right' });
        rowY += 18;
      });
      if (!sales.length) doc.fillColor(muted).font('Helvetica').fontSize(9).text('No completed sales recorded.', margin, rowY);

      const expenseY = Math.max(rowY + 26, 480);
      doc.fillColor(ink).font('Helvetica-Bold').fontSize(12).text('Operating costs', margin, expenseY);
      doc.fillColor(muted).font('Helvetica').fontSize(7.5).text('RECORDED EXPENSES', margin, expenseY + 17);
      let ey = expenseY + 34;
      data.expenses.slice(0, 8).forEach((expense) => {
        doc.fillColor(muted).font('Helvetica').fontSize(7.5).text(new Date(expense.date).toLocaleDateString('en-NG', { day: 'numeric', month: 'short' }), margin, ey, { width: 45 });
        doc.fillColor(ink).font('Helvetica').fontSize(8).text(expense.notes || expense.category, margin + 50, ey, { width: 300, ellipsis: true });
        doc.fillColor(ink).font('Helvetica-Bold').fontSize(8).text(money(expense.amountKobo), W - margin - 60, ey, { width: 60, align: 'right' });
        ey += 18;
      });
      if (!data.expenses.length) doc.fillColor(muted).font('Helvetica').fontSize(8.5).text('No expenses recorded in this period.', margin, ey);

      doc.moveTo(margin, 750).lineTo(W - margin, 750).lineWidth(0.7).strokeColor(line).stroke();
      doc.fillColor(muted).font('Helvetica').fontSize(6.5).text('Prepared by Ojaly. Confidential business report.', margin, 760);
      doc.text('03 / 03', W - margin - 40, 760, { width: 40, align: 'right' });
      doc.end();
    });
  }

  private async fetchImage(url: string | null | undefined): Promise<Buffer | null> {
    if (!url || !/^https?:\/\//i.test(url)) return null;
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(8000) });
      if (!response.ok) return null;
      const type = response.headers.get('content-type') || '';
      if (!/image\/(png|jpe?g)/i.test(type)) return null;
      const buffer = Buffer.from(await response.arrayBuffer());
      return buffer.length <= 3_000_000 ? buffer : null;
    } catch { return null; }
  }

  async exportCardPdf(businessId: string, query: ReportQueryDto): Promise<Buffer> {
    const data = await this.dashboard(businessId, query);
    const business = await this.businesses.findById(businessId).lean().exec();
    if (!business) throw new BadRequestException('Business not found.');
    return new Promise((resolve, reject) => {
      const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margin: 36 });
      const chunks: Buffer[] = [];
      doc.on('data', (c: Buffer) => chunks.push(c));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);
      const ink = '#06231A'; const orange = '#FF5A1F'; const cream = '#F4F1E8'; const muted = '#5F6B64'; const card = '#FFFFFF';
      const money = (value: number) => formatNaira(value || 0).replace('₦', 'NGN ');
      const W = doc.page.width; const H = doc.page.height;
      doc.rect(0, 0, W, H).fill(cream);
      doc.roundedRect(22, 22, W - 44, H - 44, 16).lineWidth(2).strokeColor(ink).stroke();
      doc.circle(W - 95, 65, 68).fill('#E8D26A');
      doc.fillColor(orange).roundedRect(39, 39, 13, 13, 3).fill();
      doc.fillColor(ink).font('Helvetica-Bold').fontSize(18).text('ojaly', 58, 36);
      doc.fillColor(muted).font('Helvetica').fontSize(7.5).text('OJALY BUSINESS REPORT', 39, 65, { characterSpacing: 1.2 });
      doc.fillColor(ink).font('Helvetica-Bold').fontSize(30).text(business.name, 39, 88, { width: 580, ellipsis: true });
      doc.fillColor(muted).font('Helvetica').fontSize(10).text(`${data.range.label}  ·  ${data.range.human}`, 39, 130);
      const summary = data.summary;
      const metrics = [
        ['REVENUE', money(summary.revenueKobo)],
        ['REAL PROFIT', money(summary.profitKobo)],
        ['SALES', String(summary.salesCount)],
        ['MARGIN', `${summary.profitMargin}%`],
      ];
      metrics.forEach(([label, value], i) => {
        const w = (W - 78 - 18) / 4; const x = 39 + i * (w + 6); const y = 170;
        doc.roundedRect(x, y, w, 74, 10).fill(card);
        doc.fillColor(muted).font('Helvetica-Bold').fontSize(7).text(label, x + 14, y + 13, { characterSpacing: 0.7 });
        doc.fillColor(i === 1 ? '#0B6B45' : ink).font('Helvetica-Bold').fontSize(20).text(value, x + 14, y + 33, { width: w - 28, ellipsis: true });
      });
      const best = data.bestSellers?.[0];
      doc.roundedRect(39, 267, W - 240, 92, 10).fill(card);
      doc.fillColor(muted).font('Helvetica-Bold').fontSize(7).text('BEST SELLER', 53, 282, { characterSpacing: 0.7 });
      doc.fillColor(ink).font('Helvetica-Bold').fontSize(14).text(best?.name || 'No sale in this period', 53, 301, { width: W - 290, ellipsis: true });
      if (best) doc.fillColor(muted).font('Helvetica').fontSize(9).text(`${best.quantity} sold  ·  ${money(best.revenueKobo)}`, 53, 324);
      doc.roundedRect(W - 186, 267, 147, 92, 10).fill('#E8D26A');
      doc.fillColor(muted).font('Helvetica-Bold').fontSize(7).text('MONEY OWED', W - 172, 282, { characterSpacing: 0.7 });
      doc.fillColor(ink).font('Helvetica-Bold').fontSize(18).text(money(data.debts?.outstandingKobo || 0), W - 172, 303, { width: 118 });
      doc.fillColor(muted).font('Helvetica').fontSize(8).text(`${data.debts?.count || 0} customers`, W - 172, 330);
      doc.moveTo(39, 380).lineTo(W - 39, 380).lineWidth(0.7).strokeColor('#D8D0BF').stroke();
      doc.fillColor(muted).font('Helvetica-Bold').fontSize(7).text('TOP SERVICES', 39, 397, { characterSpacing: 0.7 });
      const topServices = (data.bestSellers || []).slice(0, 4);
      let rowY = 417;
      topServices.forEach((item: any) => {
        doc.fillColor(ink).font('Helvetica').fontSize(9).text(item.name, 39, rowY, { width: 420, ellipsis: true });
        doc.fillColor(muted).font('Helvetica').fontSize(8).text(`${item.quantity} sold`, 470, rowY, { width: 80, align: 'right' });
        doc.fillColor(ink).font('Helvetica-Bold').fontSize(9).text(money(item.revenueKobo), 555, rowY, { width: 120, align: 'right' });
        rowY += 20;
      });
      if (!topServices.length) doc.fillColor(muted).font('Helvetica').fontSize(9).text('No completed sales in this period.', 39, 417);
      doc.fillColor(muted).font('Helvetica').fontSize(7.5).text(`${summary.salesCount} completed sales  ·  Average sale ${summary.salesCount ? money(Math.round(summary.revenueKobo / summary.salesCount)) : 'NGN 0'}  ·  Paid sales recorded in Ojaly, net of recorded expenses.`, 39, 505, { width: W - 78 });
      doc.moveTo(39, 528).lineTo(W - 39, 528).lineWidth(0.7).strokeColor('#D8D0BF').stroke();
      doc.fillColor(muted).font('Helvetica').fontSize(8).text(`${business.name}  ·  ${data.range.label}`, 39, 538);
      doc.text('Powered by Ojaly  ·  ojaly.org', 39, 538, { width: W - 78, align: 'right' });
      doc.end();
    });
  }

  private async periodTotals(businessId: string, from: Date, to: Date): Promise<PeriodTotals> {
    const [sales, expenses] = await Promise.all([
      this.sales.aggregate([
        { $match: { businessId, soldAt: { $gte: from, $lte: to } } },
        {
          $group: {
            _id: null,
            revenueKobo: { $sum: '$totalKobo' },
            cogsKobo: { $sum: '$costKobo' },
            grossProfitKobo: { $sum: '$grossProfitKobo' },
            salesCount: { $sum: 1 },
          },
        },
      ]).exec(),
      this.expenses.aggregate([
        { $match: { businessId, date: { $gte: from, $lte: to } } },
        { $group: { _id: null, total: { $sum: '$amountKobo' } } },
      ]).exec(),
    ]);
    const s = sales[0] || { revenueKobo: 0, cogsKobo: 0, grossProfitKobo: 0, salesCount: 0 };
    const expensesKobo = expenses[0]?.total || 0;
    return {
      revenueKobo: s.revenueKobo,
      cogsKobo: s.cogsKobo,
      expensesKobo,
      grossProfitKobo: s.grossProfitKobo,
      profitKobo: s.grossProfitKobo - expensesKobo,
      salesCount: s.salesCount,
    };
  }

  private async expensesByCategory(businessId: string, from: Date, to: Date) {
    const result = await this.expenses.aggregate([
      { $match: { businessId, date: { $gte: from, $lte: to } } },
      { $group: { _id: '$category', totalKobo: { $sum: '$amountKobo' }, count: { $sum: 1 } } },
      { $sort: { totalKobo: -1 } },
    ]).exec();
    return result.map((r: { _id: string; totalKobo: number; count: number }) => ({ category: r._id, totalKobo: r.totalKobo, count: r.count }));
  }

  private async chart(businessId: string, from: Date, to: Date) {
    const result = await this.sales.aggregate([
      { $match: { businessId, soldAt: { $gte: from, $lte: to } } },
      {
        $group: {
          _id: { $dateToString: { format: '%Y-%m-%d', date: '$soldAt', timezone: 'Africa/Lagos' } },
          revenueKobo: { $sum: '$totalKobo' },
          profitKobo: { $sum: '$grossProfitKobo' },
          sales: { $sum: 1 },
        },
      },
      { $sort: { _id: 1 } },
    ]).exec();
    const expenseChart = await this.expenses.aggregate([
      { $match: { businessId, date: { $gte: from, $lte: to } } },
      {
        $group: {
          _id: { $dateToString: { format: '%Y-%m-%d', date: '$date', timezone: 'Africa/Lagos' } },
          expensesKobo: { $sum: '$amountKobo' },
        },
      },
    ]).exec();
    const map = new Map<string, { date: string; revenueKobo: number; profitKobo: number; expensesKobo: number; sales: number }>();
    for (const r of result) map.set(r._id, { date: r._id, revenueKobo: r.revenueKobo, profitKobo: r.profitKobo, expensesKobo: 0, sales: r.sales });
    for (const e of expenseChart) {
      const entry = map.get(e._id) || { date: e._id, revenueKobo: 0, profitKobo: 0, expensesKobo: 0, sales: 0 };
      entry.expensesKobo = e.expensesKobo;
      entry.profitKobo -= e.expensesKobo;
      map.set(e._id, entry);
    }
    return [...map.values()].sort((a, b) => a.date.localeCompare(b.date));
  }

  private async bestSellers(businessId: string, from: Date, to: Date) {
    const result = await this.sales.aggregate([
      { $match: { businessId, soldAt: { $gte: from, $lte: to } } },
      { $unwind: '$items' },
      {
        $group: {
          _id: '$items.productId',
          name: { $first: '$items.name' },
          quantity: { $sum: '$items.quantity' },
          revenueKobo: { $sum: '$items.lineTotalKobo' },
          costKobo: { $sum: '$items.lineCostKobo' },
        },
      },
      { $sort: { quantity: -1, revenueKobo: -1 } },
      { $limit: 5 },
    ]).exec();
    return result.map((r: { _id: string; name: string; quantity: number; revenueKobo: number; costKobo: number }) => ({
      productId: r._id,
      name: r.name,
      quantity: r.quantity,
      revenueKobo: r.revenueKobo,
      profitKobo: r.revenueKobo - r.costKobo,
    }));
  }

  private async slowMovers(businessId: string) {
    const since = new Date(Date.now() - 30 * 86400000);
    const sold = await this.sales.aggregate([
      { $match: { businessId, soldAt: { $gte: since } } },
      { $unwind: '$items' },
      { $group: { _id: '$items.productId', quantity: { $sum: '$items.quantity' } } },
    ]).exec();
    const soldMap = new Map(sold.map((s: { _id: string; quantity: number }) => [s._id, s.quantity]));
    const products = await this.products.find({ businessId, isActive: true }).select('name quantity priceKobo images category').lean().exec();
    return products
      .map((p) => ({
        productId: p._id.toString(),
        name: p.name,
        stock: p.quantity,
        priceKobo: p.priceKobo,
        imageUrl: p.images[0] || null,
        unitsSold: soldMap.get(p._id.toString()) || 0,
      }))
      .sort((a, b) => a.unitsSold - b.unitsSold || b.stock - a.stock)
      .slice(0, 5);
  }

  private async debtTotals(businessId: string) {
    const result = await this.debts.aggregate([
      { $match: { businessId, balanceKobo: { $gt: 0 } } },
      {
        $group: {
          _id: null,
          outstandingKobo: { $sum: '$balanceKobo' },
          count: { $sum: 1 },
          overdueKobo: { $sum: { $cond: [{ $lt: ['$dueDate', new Date()] }, '$balanceKobo', 0] } },
          overdueCount: { $sum: { $cond: [{ $lt: ['$dueDate', new Date()] }, 1, 0] } },
        },
      },
    ]).exec();
    return {
      outstandingKobo: result[0]?.outstandingKobo || 0,
      count: result[0]?.count || 0,
      overdueKobo: result[0]?.overdueKobo || 0,
      overdueCount: result[0]?.overdueCount || 0,
    };
  }

  private async stockTotals(businessId: string) {
    const products = await this.products.find({ businessId, isActive: true }).select('variants').lean().exec();
    let units = 0;
    let costValueKobo = 0;
    let retailValueKobo = 0;
    let lowStock = 0;
    for (const p of products) {
      for (const v of p.variants) {
        units += v.quantity;
        costValueKobo += v.quantity * v.costPriceKobo;
        retailValueKobo += v.quantity * v.priceKobo;
        if (v.quantity <= v.lowStockThreshold) lowStock++;
      }
    }
    return { units, costValueKobo, retailValueKobo, potentialProfitKobo: retailValueKobo - costValueKobo, lowStock, products: products.length };
  }

  private buildInsights(input: {
    totals: PeriodTotals;
    previous: PeriodTotals;
    comparison: { profitPercent: number; revenuePercent: number };
    debts: { outstandingKobo: number; count: number; overdueCount: number };
    stock: { lowStock: number };
    bestSellers: { name: string; quantity: number }[];
    businessName: string;
    rangeLabel: string;
  }): string[] {
    const { totals, previous, comparison, debts, stock, bestSellers, rangeLabel } = input;
    const insights: string[] = [];
    if (totals.salesCount === 0) {
      insights.push(`No sales recorded ${rangeLabel === 'today' ? 'today' : `for ${rangeLabel}`} yet. Record one as soon as money enters your hand — that's how the truth starts.`);
    } else {
      const direction = comparison.profitPercent > 0 ? 'up' : comparison.profitPercent < 0 ? 'down' : 'flat';
      insights.push(
        `You made ${formatNaira(totals.profitKobo)} profit ${rangeLabel}, ${direction === 'flat' ? 'about the same as' : `${direction} ${Math.abs(comparison.profitPercent)}% from`} the previous period.`,
      );
      if (bestSellers[0]) {
        insights.push(`${bestSellers[0].name} is your best seller — ${bestSellers[0].quantity} sold. Keep it in stock.`);
      }
    }
    if (previous.profitKobo === 0 && totals.profitKobo > 0) {
      insights.push('This is your first profitable period on record. Save this report.');
    }
    if (debts.outstandingKobo > 0) {
      insights.push(
        `${formatNaira(debts.outstandingKobo)} is sitting in debts across ${debts.count} customer${debts.count === 1 ? '' : 's'}${debts.overdueCount ? `, and ${debts.overdueCount} is overdue` : ''}. Send a reminder today.`,
      );
    }
    if (stock.lowStock > 0) {
      insights.push(`${stock.lowStock} item${stock.lowStock === 1 ? '' : 's'} ${stock.lowStock === 1 ? 'is' : 'are'} at or below your low-stock line. Restock before it costs you a sale.`);
    }
    if (totals.revenueKobo > 0) {
      const margin = Math.round((totals.profitKobo / totals.revenueKobo) * 100);
      insights.push(`Your profit margin is ${margin}%. ${margin < 20 ? 'Look at your costs — there may be money hiding there.' : 'That is healthy. Keep your prices and costs where they are.'}`);
    }
    return insights;
  }

  private async trafficSummary(businessId: string, from: Date, to: Date) {
    const [visits, bookings] = await Promise.all([
      this.visits.find({ businessId, createdAt: { $gte: from, $lte: to } }).select('visitorId path source createdAt').lean().exec(),
      this.bookingsModel.countDocuments({ businessId, source: 'storefront', createdAt: { $gte: from, $lte: to } }).exec(),
    ]);
    const visitors = new Set(visits.map((row) => row.visitorId));
    const group = (field: 'source' | 'path') => {
      const map = new Map<string, { visits: number; visitors: Set<string> }>();
      for (const row of visits) {
        const key = String(row[field] || (field === 'source' ? 'direct' : '/'));
        const item = map.get(key) || { visits: 0, visitors: new Set<string>() };
        item.visits += 1; item.visitors.add(row.visitorId); map.set(key, item);
      }
      return [...map.entries()].map(([key, value]) => ({ key, visits: value.visits, visitors: value.visitors.size })).sort((a, b) => b.visits - a.visits).slice(0, 5);
    };
    return {
      visitors: visitors.size, pageViews: visits.length, bookings,
      conversionPercent: visitors.size ? Math.round((bookings / visitors.size) * 1000) / 10 : 0,
      sources: group('source'), pages: group('path'),
    };
  }

  private async exportData(businessId: string, query: ReportQueryDto) {
    const preset = (query.range || 'month') as DateRangePreset;
    const range = resolveDateRange(preset, query.from, query.to);
    const business = await this.businesses.findById(businessId).lean().exec();
    if (!business) throw new BadRequestException('Business not found.');
    const [summary, sales, expenses, bestSellers, traffic] = await Promise.all([
      this.periodTotals(businessId, range.from, range.to),
      this.sales.find({ businessId, soldAt: { $gte: range.from, $lte: range.to } }).sort({ soldAt: 1 }).lean().exec(),
      this.expenses.find({ businessId, date: { $gte: range.from, $lte: range.to } }).sort({ date: 1 }).lean().exec(),
      this.bestSellers(businessId, range.from, range.to),
      this.trafficSummary(businessId, range.from, range.to),
    ]);
    return {
      business,
      rangeLabel: humanRangeLabel(range),
      summary,
      sales,
      expenses,
      bestSellers,
      traffic,
      insights: [
        `Revenue: ${formatNaira(summary.revenueKobo)} from ${summary.salesCount} sale${summary.salesCount === 1 ? '' : 's'}.`,
        `Net profit: ${formatNaira(summary.profitKobo)} after ${formatNaira(summary.expensesKobo)} in expenses.`,
        `Cost of goods sold: ${formatNaira(summary.cogsKobo)}.`,
        `Generated by Ojaly on ${new Date().toLocaleDateString('en-NG')}.`,
      ],
    };
  }
}
