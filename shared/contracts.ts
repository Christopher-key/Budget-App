// Budget model used on devices. Encrypted cloud wire formats live in cloud.ts.
// Monetary inputs are decimal STRINGS. No credentials belong in this schema.
export type PayFrequency = 'monthly' | 'biWeekly' | 'weekly';
export interface ExpenseEntry {
  id: string; name: string; amount: string;
  fixedPaymentId?: string; fixedPaymentName?: string; fixedDueDay?: number;
}
export interface BucketEntry { id: string; name: string; contribution: string; withdrawal: string }
export interface BudgetPlan {
  payroll: string; extra: string; savings: string; savingsWithdrawn: string;
  expenses: ExpenseEntry[]; bucketEntries: BucketEntry[];
}
export interface PeriodBudget { realistic: BudgetPlan; budgeted: BudgetPlan }
export interface ReportedExpense {
  id: string; date: string; dayOfMonth: number; category: string; amount: string; note: string;
  fixedPaymentId?: string;
}
export interface MonthlyBudget {
  id: string; date: string; periods: PeriodBudget[];
  paySchedule: { frequency: PayFrequency; days: number[] }; transactions: ReportedExpense[];
  expenseCategories?: string[];
}
export interface ExpenseCategory { name: string; isActive: boolean }
export interface SavingsBucket { id: string; name: string; target: string; isActive: boolean }
export interface FixedPaymentRecord {
  id: string; date: string; amount: string;
  // Legacy records without budgetMonth update only the payoff tracker.
  budgetMonth?: string; kind?: 'recurring'; previousEndMonth?: string;
  interest?: string; principal?: string; balanceAfter?: string;
}
export interface FixedPayment {
  id: string; name: string; category: string; monthlyAmount: string; dueDay: number;
  startMonth: string; endMonth: string; isApplied: boolean;
  payoffBalance: string; annualRate: string; rateType: 'apr' | 'apy';
  history: FixedPaymentRecord[];
}
export interface ExportAudit {
  id: string; createdAt: string; monthIds: string[]; status: 'downloadRequested';
}
export interface Ledger {
  schemaVersion: 1; months: MonthlyBudget[]; savingsBuckets: SavingsBucket[];
  payFrequency: PayFrequency; exportHistory: ExportAudit[];
  fixedPayments?: FixedPayment[];
  expenseCategories?: ExpenseCategory[];
  animationsEnabled?: boolean;
  darkModeEnabled?: boolean;
}
export interface AccountStatus { state: 'new' | 'locked' | 'archived' | 'erased'; epoch: number; accountId: string; revision?: number }
export interface UnlockResponse { epoch: number; unlockToken: string; expiresAt: string }
// Decrypted device state only; cloud requests use cloud.ts encrypted envelopes.
export interface BudgetEnvelope { epoch: number; revision: number; ledger: Ledger }
export const MAX_FAILED_PASSWORDS = 3;
export type ArchiveAssessment = 'suspected-attack' | 'possible-user-error' | 'undetermined';
export type ArchiveSignal = 'multiple-sources' | 'repeat-archive-within-24h' | 'rapid-failures' | 'single-known-source' | 'unknown-source';
export type ArchiveResolution = 'user-error' | 'security-reviewed';
export interface ArchiveAccountRecord {
  accountId: string; archiveId: string; archivedAt: string; status: 'archived' | 'reopened';
  assessment: ArchiveAssessment; signals: ArchiveSignal[]; failedAttempts: 3; version: number;
  reviewedAt?: string; resolution?: ArchiveResolution;
}
export const UNLOCK_HEADER = 'X-Budget-Unlock';
