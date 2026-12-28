"use client";

import { Fragment, useEffect, useMemo, useState, type FormEvent, type ReactNode } from "react";
import { collection, onSnapshot, query, where } from "firebase/firestore";
import type { User } from "firebase/auth";
import { db } from "@/lib/firebase";
import "./my-tampohay.css";

type RegistrationStatus = "Pending" | "Approved" | "Deleted";
type Registration = { id: string; userId: string; year: number; name: string; unit: string; shares: number; status: RegistrationStatus; registrationFeeAmount?: number; approvedAt?: unknown };
type Contribution = { id: string; userId: string; year: number; month: number; period: 1 | 2; amount: number; paid: boolean; paidAt?: unknown };
type PayrollDate = { id: string; year: number; month: number; period: 1 | 2; payrollDate: string };
type MoneyPotSummary = { year: number; totalMoneyCollection: number; outstandingLoanPrincipal: number; availableFunds: number };
type Installment = { installment: number; dueDate: string; amount: number; paid: boolean };
type Loan = { id: string; userId: string; year: number; name: string; unit: string; amount: number; termMonths: number; monthlyInterestRate?: number; monthlyDue: number; interestAmount: number; totalDue: number; status: "Pending" | "Approved" | "Disapproved"; repaymentSchedule?: Installment[]; createdAt?: unknown };
type Release = { id: string; userId: string; year: number; name: string; unit: string; shares: number; contributionTotal: number; releaseInterest: number; totalRelease: number; releasePool: number; perShareInterest: number };
type UserTab = "myContribution" | "myCashloan" | "myRelease";
type AdminTab = "Registrants" | "Cash Contribution" | "Cash Loan" | "Cash Release" | "Money Pot";

const monthNames = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const php = new Intl.NumberFormat("en-PH", { style: "currency", currency: "PHP", minimumFractionDigits: 2 });
const minimumLoanAmount = 500;
const maximumLoanAmount = 100000;
const callables = {
  register: "registerTampohay",
  registrationStatus: "setTampohayRegistrationStatus",
  contribution: "setTampohayContributionPaid",
  applyLoan: "applyTampohayLoan",
  reviewLoan: "reviewTampohayLoan",
  installment: "setTampohayLoanInstallmentPaid",
  payrollDate: "setTampohayPayrollDate",
  payrollDates: "getTampohayPayrollDates",
  moneyPot: "getTampohayMoneyPot",
  release: "calculateTampohayRelease",
} as const;

function asDate(value: unknown) {
  if (value && typeof value === "object" && "toDate" in value && typeof value.toDate === "function") return (value.toDate as () => Date)();
  if (value instanceof Date) return value;
  return null;
}

function shortDate(value: unknown) {
  const date = asDate(value);
  return date ? new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Manila", day: "numeric", month: "short", year: "2-digit" }).format(date) : "—";
}

function dueDay(value?: string) {
  const day = Number(value?.split("-")[2]);
  if (!Number.isInteger(day) || day < 1 || day > 31) return "—";
  const suffix = day % 100 >= 11 && day % 100 <= 13 ? "th" : ({ 1: "st", 2: "nd", 3: "rd" } as Record<number, string>)[day % 10] ?? "th";
  return `${day}${suffix}`;
}

function lastDayOfMonth(year: number, month: number) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function manilaToday(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en", { timeZone: "Asia/Manila", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(date);
  const part = (type: string) => parts.find((item) => item.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

function addDaysToDateKey(value: string, days: number) {
  const [year, month, day] = value.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

function addMonthsToDateKey(value: string, months: number) {
  const [year, month, day] = value.split("-").map(Number);
  const targetMonth = month - 1 + months;
  const targetYear = year + Math.floor(targetMonth / 12);
  const normalizedMonth = ((targetMonth % 12) + 12) % 12;
  const lastDay = new Date(Date.UTC(targetYear, normalizedMonth + 1, 0)).getUTCDate();
  return `${targetYear}-${String(normalizedMonth + 1).padStart(2, "0")}-${String(Math.min(day, lastDay)).padStart(2, "0")}`;
}

function maxLoanTermForYear(year: number, startDate: string) {
  const latestDueDate = `${year}-11-30`;
  const firstDueDate = addMonthsToDateKey(startDate, 1);
  let maxTerm = 0;
  for (let term = 1; term <= 6; term += 1) {
    if (addMonthsToDateKey(firstDueDate, term - 1) > latestDueDate) break;
    maxTerm = term;
  }
  return maxTerm;
}

function contributionLatePenalty(contribution: Contribution, schedules: PayrollDate[], today: string) {
  const schedule = schedules.find((item) => item.year === contribution.year && item.month === contribution.month && item.period === contribution.period);
  if (!schedule) return 0;
  const penaltyStart = addDaysToDateKey(schedule.payrollDate, 3);
  if (contribution.paid) {
    const paidAt = asDate(contribution.paidAt);
    return paidAt && manilaToday(paidAt) >= penaltyStart ? 30 : 0;
  }
  return today >= penaltyStart ? 30 : 0;
}

function overdueInstallments(loan: Loan) {
  return (loan.repaymentSchedule ?? []).filter((installment) => !installment.paid && installment.dueDate < manilaToday()).length;
}

function money(value: number) {
  return php.format(Number.isFinite(value) ? value : 0);
}

function errorText(cause: unknown, fallback: string) {
  if (cause && typeof cause === "object" && "message" in cause && typeof cause.message === "string") {
    if (cause.message === "internal [0]") return "Could not contact the Tampohay service. Please try again later.";
    return cause.message;
  }
  return fallback;
}

export default function MyTampohay({ user, isSuperAdmin }: { user: User; isSuperAdmin: boolean }) {
  const currentYear = new Date().getFullYear();
  const defaultYear = Math.max(currentYear, 2027);
  const yearOptions = isSuperAdmin ? [currentYear - 1, defaultYear] : [defaultYear, defaultYear + 1];
  const [year, setYear] = useState(defaultYear);
  const [payrollMonthYear, setPayrollMonthYear] = useState(`${currentYear}-${String(new Date().getMonth() + 1).padStart(2, "0")}`);
  const [payrollPeriod, setPayrollPeriod] = useState<1 | 2>(1);
  const [payrollDate, setPayrollDate] = useState("");
  const [payrollDates, setPayrollDates] = useState<PayrollDate[]>([]);
  const [moneyPotSummary, setMoneyPotSummary] = useState<MoneyPotSummary | null>(null);
  const [today, setToday] = useState(manilaToday());
  const [userTab, setUserTab] = useState<UserTab>("myContribution");
  const [adminTab, setAdminTab] = useState<AdminTab>("Registrants");
  const [registration, setRegistration] = useState<Registration | null>(null);
  const [registrations, setRegistrations] = useState<Registration[]>([]);
  const [contributions, setContributions] = useState<Contribution[]>([]);
  const [loans, setLoans] = useState<Loan[]>([]);
  const [releases, setReleases] = useState<Release[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [search, setSearch] = useState("");
  const [shareCount, setShareCount] = useState(1);
  const [descriptionsDialog, setDescriptionsDialog] = useState(false);
  const [payHereDialog, setPayHereDialog] = useState(false);
  const [registrationDialog, setRegistrationDialog] = useState<"shares" | "confirm" | null>(null);
  const [registrationToDelete, setRegistrationToDelete] = useState<Registration | null>(null);
  const [loanDialog, setLoanDialog] = useState<"details" | "confirm" | null>(null);
  const [loanAmount, setLoanAmount] = useState(500);
  const [loanTerm, setLoanTerm] = useState(1);

  useEffect(() => {
    const timer = window.setInterval(() => setToday(manilaToday()), 60_000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    const [selectedYear, selectedMonth] = payrollMonthYear.split("-").map(Number);
    const saved = payrollDates.find((item) => item.year === selectedYear && item.month === selectedMonth && item.period === payrollPeriod);
    setPayrollDate(saved?.payrollDate ?? "");
  }, [payrollMonthYear, payrollPeriod, payrollDates]);

  useEffect(() => {
    if (!db) {
      setError("Firebase is not configured for myTampohay.");
      setLoading(false);
      return;
    }
    const firestore = db;
    setLoading(true);
    setError("");
    setPayrollDates([]);
    setMoneyPotSummary(null);
    let active = true;
    let settled = 0;
    const initialChannels = new Set<string>();
    const ready = (key: string) => {
      initialChannels.add(key);
      settled = initialChannels.size;
      if (settled === 6) setLoading(false);
    };
    const collectionQuery = (name: string) => isSuperAdmin
      ? query(collection(firestore, name), where("year", "==", year))
      : query(collection(firestore, name), where("userId", "==", user.uid), where("year", "==", year));

    const stopRegistration = onSnapshot(collectionQuery("tampohayRegistrations"), (snapshot) => {
      const nextRegistrations = snapshot.docs.map((item) => ({ id: item.id, ...item.data() } as Registration));
      setRegistrations(nextRegistrations);
      if (!isSuperAdmin) setRegistration(nextRegistrations[0] ?? null);
      ready("registrations");
    }, (cause) => { setError(errorText(cause, "Could not load Tampohay registrations.")); ready("registrations"); });

    const stopContributions = onSnapshot(collectionQuery("tampohayContributions"), (snapshot) => {
      setContributions(snapshot.docs.map((item) => ({ id: item.id, ...item.data() } as Contribution)));
      ready("contributions");
    }, (cause) => { setError(errorText(cause, "Could not load Tampohay contributions.")); ready("contributions"); });

    const stopLoans = onSnapshot(collectionQuery("tampohayLoans"), (snapshot) => {
      setLoans(snapshot.docs.map((item) => ({ id: item.id, ...item.data() } as Loan)));
      ready("loans");
    }, (cause) => { setError(errorText(cause, "Could not load Tampohay loans.")); ready("loans"); });

    const stopReleases = onSnapshot(collectionQuery("tampohayReleases"), (snapshot) => {
      setReleases(snapshot.docs.map((item) => ({ id: item.id, ...item.data() } as Release)));
      ready("releases");
    }, (cause) => { setError(errorText(cause, "Could not load Tampohay releases.")); ready("releases"); });

    void call<Record<string, unknown>, PayrollDate[]>(callables.payrollDates, { year })
      .then((items) => { if (active) setPayrollDates(items ?? []); })
      .catch((cause) => { if (active) setError(errorText(cause, "Could not load Tampohay payroll dates.")); })
      .finally(() => { if (active) ready("payrollDates"); });

    void call<Record<string, unknown>, MoneyPotSummary>(callables.moneyPot, { year })
      .then((summary) => { if (active) setMoneyPotSummary(summary); })
      .catch((cause) => { if (active) setError(errorText(cause, "Could not load available cash loan funds.")); })
      .finally(() => { if (active) ready("moneyPot"); });

    return () => { active = false; stopRegistration(); stopContributions(); stopLoans(); stopReleases(); };
  }, [isSuperAdmin, user.uid, year]);

  const visibleRegistrations = useMemo(() => registrations
    .filter((item) => item.status !== "Deleted")
    .filter((item) => `${item.name} ${item.unit} ${item.status}`.toLowerCase().includes(search.trim().toLowerCase()))
    .sort((left, right) => left.name.localeCompare(right.name)), [registrations, search]);
  const visibleLoans = useMemo(() => loans
    .filter((item) => `${item.name} ${item.unit} ${item.status}`.toLowerCase().includes(search.trim().toLowerCase()))
    .sort((left, right) => (asDate(right.createdAt)?.getTime() ?? 0) - (asDate(left.createdAt)?.getTime() ?? 0)), [loans, search]);
  const visibleReleases = useMemo(() => releases
    .filter((item) => `${item.name} ${item.unit}`.toLowerCase().includes(search.trim().toLowerCase()))
    .sort((left, right) => left.name.localeCompare(right.name)), [releases, search]);
  const moneyPot = useMemo(() => {
    const paidContributions = contributions.reduce((total, item) => total + (item.paid ? Number(item.amount || 0) : 0), 0);
    const loanInterest = loans.reduce((total, item) => total + (item.status === "Approved" ? Number(item.interestAmount || 0) : 0), 0);
    const overduePenalties = loans.reduce((total, item) => total + (item.status === "Approved" ? overdueInstallments(item) * 30 : 0), 0);
    const activeUserIds = new Set(registrations.filter((item) => item.status === "Approved").map((item) => item.userId));
    const contributionPenalties = contributions
      .filter((item) => activeUserIds.has(item.userId))
      .reduce((total, item) => total + contributionLatePenalty(item, payrollDates, today), 0);
    const registrationFees = registrations
      .filter((item) => item.status === "Approved")
      .reduce((total, item) => total + (Number.isFinite(Number(item.registrationFeeAmount)) ? Number(item.registrationFeeAmount) : 20), 0);
    const releasePool = Math.round((loanInterest + overduePenalties + contributionPenalties + registrationFees) * 100) / 100;
    return {
      paidContributions: Math.round(paidContributions * 100) / 100,
      loanInterest: Math.round(loanInterest * 100) / 100,
      overduePenalties: Math.round(overduePenalties * 100) / 100,
      contributionPenalties: Math.round(contributionPenalties * 100) / 100,
      registrationFees: Math.round(registrationFees * 100) / 100,
      releasePool,
      total: Math.round((paidContributions + releasePool) * 100) / 100,
    };
  }, [contributions, loans, payrollDates, registrations, today]);
  // Loan eligibility is based on the year-wide Money Pot returned by the API.
  // Member Firestore listeners are scoped to the current user, so moneyPot.total
  // here only contains that member's records and can understate the shared funds.
  const availableCashLoanFunds = moneyPotSummary?.year === year ? moneyPotSummary.availableFunds : null;
  const maxAvailableLoanTerm = maxLoanTermForYear(year, today);
  const availableLoanTerms = Array.from({ length: maxAvailableLoanTerm }, (_, index) => index + 1);
  const loanAmountInvalid = !Number.isFinite(loanAmount) || loanAmount < minimumLoanAmount || loanAmount > maximumLoanAmount;
  const loanExceedsAvailableFunds = availableCashLoanFunds === null || Math.round(loanAmount * 100) > Math.round(availableCashLoanFunds * 100);
  const selectedRegistration = isSuperAdmin ? null : registration;
  const hasApprovedRegistration = selectedRegistration?.status === "Approved";
  const hasPaidCashContribution = contributions.some((item) => item.paid);
  const projectedInterest = Math.round(loanAmount * 0.05 * loanTerm * 100) / 100;
  const projectedTotal = Math.round((loanAmount + projectedInterest) * 100) / 100;
  const projectedMonthly = Math.round((projectedTotal / loanTerm) * 100) / 100;
  const release = releases.find((item) => item.userId === user.uid);

  async function call<RequestData extends Record<string, unknown>, ResponseData>(name: string, payload: RequestData) {
    const baseUrl = process.env.NEXT_PUBLIC_WISHLIST_API_URL?.trim().replace(/\/+$/, "");
    if (!baseUrl) throw new Error("The Tampohay service is not configured.");
    const response = await fetch(`${baseUrl}/${name}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${await user.getIdToken()}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });
    const result = await response.json().catch(() => null) as { data?: ResponseData; error?: { message?: string } } | null;
    if (!response.ok) throw new Error(result?.error?.message || "The Tampohay service could not complete this request.");
    return result?.data as ResponseData;
  }

  async function refreshMoneyPotSummary() {
    const summary = await call<Record<string, unknown>, MoneyPotSummary>(callables.moneyPot, { year });
    setMoneyPotSummary(summary);
  }

  async function runAction(key: string, action: () => Promise<void>, success: string) {
    setBusy(key);
    setError("");
    setNotice("");
    try {
      await action();
      setNotice(success);
      void refreshMoneyPotSummary().catch((cause) => setError(errorText(cause, "Could not refresh available cash loan funds.")));
    } catch (cause) {
      setError(errorText(cause, "Tampohay could not save this change."));
    } finally {
      setBusy("");
    }
  }

  function submitRegistration(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!Number.isInteger(shareCount) || shareCount < 1 || shareCount > 5) return;
    setRegistrationDialog("confirm");
  }

  function confirmRegistration() {
    void runAction("register", async () => {
      await call(callables.register, { year, shares: shareCount });
      setRegistrationDialog(null);
    }, "Your Tampohay registration was sent for approval.");
  }

  function confirmLoan() {
    void runAction("apply-loan", async () => {
      await call(callables.applyLoan, { year, amount: loanAmount, termMonths: loanTerm });
      setLoanDialog(null);
    }, "Your cash loan application was sent for review.");
  }

  function savePayrollDate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const [selectedYear, selectedMonth] = payrollMonthYear.split("-").map(Number);
    if (!Number.isInteger(selectedYear) || !Number.isInteger(selectedMonth) || !payrollDate) return;
    void runAction("payroll-date", async () => {
      const result = await call<Record<string, unknown>, { updated: boolean; schedule: PayrollDate }>(callables.payrollDate, {
        year: selectedYear,
        month: selectedMonth,
        period: payrollPeriod,
        payrollDate,
      });
      setPayrollDates((current) => [
        ...current.filter((item) => !(item.year === selectedYear && item.month === selectedMonth && item.period === payrollPeriod)),
        result.schedule,
      ]);
    }, `${monthNames[selectedMonth - 1]} ${selectedYear} ${payrollPeriod === 1 ? "1st–15th" : "16th–end"} payroll date was saved.`);
  }

  const userTabs: UserTab[] = ["myContribution", "myCashloan", "myRelease"];
  const adminTabs: AdminTab[] = ["Registrants", "Cash Contribution", "Cash Loan", "Cash Release", "Money Pot"];
  const visibleApprovedRegistrations = visibleRegistrations.filter((item) => item.status === "Approved");
  const hasApprovedRegistrations = registrations.some((item) => item.status === "Approved");

  return <section className="tampohay-page" aria-labelledby="tampohay-title">
    <header className="tampohay-heading">
      <div><p className="eyebrow">{isSuperAdmin ? "Admin Panel" : "Member services"}</p><h2 id="tampohay-title">{isSuperAdmin ? "Tampohay" : "myTampohay"}</h2><p className="muted">Share registration, quincena contributions, cash loans, and annual release.</p></div>
      <label className="tampohay-year">Tampohay year<select value={year} onChange={(event) => { const selectedYear = Number(event.target.value); setYear(selectedYear); setPayrollMonthYear(`${selectedYear}-${payrollMonthYear.split("-")[1] ?? "01"}`); setSearch(""); setError(""); setNotice(""); }}>{yearOptions.map((optionYear) => <option key={optionYear} value={optionYear}>{optionYear}</option>)}</select></label>
    </header>

    {error && !registrationDialog && !loanDialog && <p className="tampohay-message is-error" role="alert">{error}</p>}
    {notice && <p className="tampohay-message is-success" role="status">{notice}</p>}

    {!isSuperAdmin && <section className="tampohay-registration-card">
      <div className="tampohay-registration-info"><p className="eyebrow">{registration?.status === "Approved" ? "Membership approved" : registration?.status === "Pending" ? "Awaiting approval" : "Registration"}</p><div className="tampohay-registration-title"><h3>{registration?.status === "Approved" ? `${registration.shares} share${registration.shares === 1 ? "" : "s"} · ${year}` : registration?.status === "Pending" ? "Your registration is under review" : "Join Tampohay"}</h3><button className="tampohay-description-link plain-action" type="button" onClick={() => setDescriptionsDialog(true)}>Click Descriptions Here</button></div></div>
      <div className="tampohay-registration-actions"><button className="tampohay-secondary" type="button" onClick={() => setPayHereDialog(true)}>Pay Here</button>{!registration && <button className="tampohay-primary" type="button" onClick={() => { setShareCount(1); setRegistrationDialog("shares"); }}>Register</button>}</div>
      {registration?.status === "Deleted" && <p className="tampohay-release-note">This year&apos;s registration was deleted by the Super Admin.</p>}
    </section>}

    <div className="tampohay-workspace">
      <nav className="tampohay-tabs" aria-label={isSuperAdmin ? "Tampohay sections" : "Tampohay account"}>
        {isSuperAdmin && <p className="tampohay-tabs-heading">Sections</p>}
        {(isSuperAdmin ? adminTabs : userTabs).map((tab, index) => {
          const active = isSuperAdmin ? adminTab === tab : userTab === tab;
          return <button key={tab} type="button" aria-pressed={active} className={active ? "is-active" : ""} onClick={() => { setSearch(""); if (isSuperAdmin) setAdminTab(tab as AdminTab); else setUserTab(tab as UserTab); }}>
            {isSuperAdmin && <span className="tampohay-tab-number">[{index + 1}]</span>}
            <span>{tab}</span>
          </button>;
        })}
      </nav>

      <div className="tampohay-content">
        {isSuperAdmin && adminTab !== "Money Pot" && <div className={`tampohay-admin-toolbar${adminTab === "Cash Loan" ? " is-loan" : ""}`}>
          <label className="tampohay-search">Search Tampohay records<input type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Name or unit" /></label>
          {adminTab !== "Cash Loan" && <>
          <form className="tampohay-payroll-form" onSubmit={savePayrollDate}>
            <label>Month Year<input type="month" min={`${currentYear - 1}-01`} max={`${currentYear + 1}-12`} value={payrollMonthYear} onChange={(event) => { const value = event.target.value; if (!/^\d{4}-\d{2}$/.test(value)) return; setPayrollMonthYear(value); setYear(Number(value.slice(0, 4))); setSearch(""); }} required /></label>
            <label>Payroll Date<input type="date" value={payrollDate} onChange={(event) => setPayrollDate(event.target.value)} required /></label>
            <label>Quincena<select value={payrollPeriod} onChange={(event) => setPayrollPeriod(Number(event.target.value) as 1 | 2)}><option value={1}>1st–15th</option><option value={2}>16th–end</option></select></label>
            <button className="tampohay-primary" type="submit" disabled={!payrollDate || busy === "payroll-date"}>{busy === "payroll-date" ? "Saving…" : "Save"}</button>
          </form>
          <p className="tampohay-payroll-note">An unpaid quincena gets a one-time ₱30 late fee after two full days from its payroll date.</p>
          </>}
        </div>}
        {loading ? <p className="muted">Loading Tampohay records…</p> : isSuperAdmin ? <>
          {adminTab === "Registrants" && <div className="tampohay-table-wrap">
            <table className="tampohay-table">
              <thead><tr><th>Name</th><th>Unit</th><th>Share</th><th>Status</th><th>Action</th></tr></thead>
              <tbody>
                {visibleRegistrations.map((item) => <tr key={item.id}>
                  <td>{item.name}</td><td>{item.unit}</td><td>{item.shares}</td>
                  <td><span className={`tampohay-status status-${item.status.toLowerCase()}`}>{item.status}</span></td>
                  <td className="tampohay-actions">
                    {item.status !== "Approved" && <button type="button" disabled={busy === `registration-${item.userId}`} onClick={() => void runAction(`registration-${item.userId}`, async () => { await call(callables.registrationStatus, { year, userId: item.userId, status: "Approved" }); }, `${item.name} was approved.`)}>Approve</button>}
                    {item.status === "Approved" && <button type="button" disabled={busy === `registration-${item.userId}`} onClick={() => void runAction(`registration-${item.userId}`, async () => { await call(callables.registrationStatus, { year, userId: item.userId, status: "Pending" }); }, `${item.name} was set to Pending.`)}>Pending</button>}
                    <button type="button" className="is-danger" disabled={busy === `registration-${item.userId}`} onClick={() => { setError(""); setRegistrationToDelete(item); }}>Delete</button>
                  </td>
                </tr>)}
                {visibleRegistrations.length === 0 && <EmptyRow columns={5} text="No registrations match this search." />}
              </tbody>
            </table>
          </div>}

          {adminTab === "Cash Contribution" && <div className="tampohay-table-wrap">
            <table className="tampohay-table tampohay-contribution-table">
              <thead>
                <tr>
                  <th rowSpan={2}>Name</th><th rowSpan={2}>Unit</th><th rowSpan={2}>Share</th>
                  {monthNames.map((month, index) => <th key={month} className="tampohay-month-heading" colSpan={2}>{month}</th>)}
                  <th rowSpan={2}>Total</th>
                </tr>
                <tr>{monthNames.flatMap((month, index) => <Fragment key={month}>
                  <th className="tampohay-period-heading">1–15</th>
                  <th className="tampohay-period-heading">16–{lastDayOfMonth(year, index + 1)}</th>
                </Fragment>)}</tr>
              </thead>
              <tbody>
                {visibleApprovedRegistrations.map((item) => {
                  const memberContributions = contributions.filter((entry) => entry.userId === item.userId);
                  const totalPaid = memberContributions.reduce((total, entry) => total + (entry.paid ? entry.amount : 0), 0);
                  return <tr key={item.id}>
                    <td>{item.name}</td><td>{item.unit}</td><td>{item.shares}</td>
                    {monthNames.flatMap((month, index) => [1, 2].map((period) => {
                      const monthNumber = index + 1;
                      const contribution = memberContributions.find((entry) => entry.month === monthNumber && entry.period === period);
                      const paid = Boolean(contribution?.paid);
                      const amount = contribution?.amount ?? item.shares * 500;
                      const latePenalty = contribution ? contributionLatePenalty(contribution, payrollDates, today) : 0;
                      const periodLabel = period === 1 ? "1st–15th" : `16th–${dueDay(`${year}-${String(monthNumber).padStart(2, "0")}-${lastDayOfMonth(year, monthNumber)}`)}`;
                      const actionKey = `contribution-${item.userId}-${index}-${period}`;
                      return <td key={`${month}-${period}`} className={paid ? "tampohay-contribution-paid" : "tampohay-contribution-unpaid"}>
                        <button type="button" className={`tampohay-paid-toggle${paid ? " is-paid" : ""}`} aria-label={`${item.name}, ${month} ${periodLabel}: ${paid ? "paid" : "unpaid"}; ${money(amount)}`} title={`${month} ${periodLabel} · ${paid ? "Paid" : "Unpaid"}`} disabled={!contribution || busy === actionKey} onClick={() => contribution && void runAction(actionKey, async () => { await call(callables.contribution, { year, userId: item.userId, month: monthNumber, period, paid: !paid }); }, `${item.name}'s ${month} ${periodLabel} contribution was updated.`)}>{money(amount)}</button>
                        {latePenalty > 0 && <span className="tampohay-late-fee">Late fee +{money(latePenalty)}</span>}
                      </td>;
                    }))}
                    <td className="tampohay-paid-total">{money(totalPaid)}</td>
                  </tr>;
                })}
                {visibleApprovedRegistrations.length === 0 && <EmptyRow columns={28} text={hasApprovedRegistrations ? "No approved registrants match this search." : "No approved registrants for this year."} />}
              </tbody>
            </table>
          </div>}

          {adminTab === "Cash Loan" && <section className="tampohay-loan-admin">
            <div className="tampohay-loan-funds-summary"><span>Available cash loan funds</span><strong>{availableCashLoanFunds === null ? "Loading…" : money(availableCashLoanFunds)}</strong></div>
            <p className="tampohay-loan-scroll-hint">Scroll horizontally to view all loan details.</p>
            <div className="tampohay-table-wrap tampohay-loan-table-wrap" role="region" aria-label="Cash loan applications" tabIndex={0}>
            <table className="tampohay-table tampohay-loan-table">
              <thead><tr><th>Date</th><th>Name</th><th>Unit</th><th>Loan Amount</th><th>Interest</th><th>Loan Term</th><th>Due</th><th>Monthly</th><th>Overdue Penalty</th><th>Total</th><th>Status / Action</th></tr></thead>
              <tbody>
                {visibleLoans.map((loan) => {
                  const penalty = overdueInstallments(loan) * 30;
                  const nextDueDate = loan.repaymentSchedule?.find((installment) => !installment.paid)?.dueDate;
                  const monthlyRate = loan.monthlyInterestRate ?? (loan.amount ? loan.interestAmount / loan.amount / loan.termMonths : 0.05);
                  return <tr key={loan.id}>
                    <td>{shortDate(loan.createdAt)}</td><td>{loan.name}</td><td>{loan.unit}</td>
                    <td>{money(loan.amount)}</td><td>{Math.round(monthlyRate * 100)}%</td><td>{loan.termMonths} mo.</td>
                    <td>{dueDay(nextDueDate)}</td><td>{money(loan.monthlyDue)}</td><td>{money(penalty)}</td><td>{money(loan.totalDue + penalty)}</td>
                    <td>
                      <span className={`tampohay-status status-${loan.status.toLowerCase()}`}>{loan.status}</span>
                      <div className="tampohay-actions tampohay-loan-actions">
                        {loan.status === "Pending" && <>
                          <button type="button" disabled={busy === loan.id} onClick={() => void runAction(loan.id, async () => { await call(callables.reviewLoan, { loanId: loan.id, status: "Approved" }); }, "Cash loan approved.")}>Approve</button>
                          <button type="button" className="is-danger" disabled={busy === loan.id} onClick={() => void runAction(loan.id, async () => { await call(callables.reviewLoan, { loanId: loan.id, status: "Disapproved" }); }, "Cash loan disapproved.")}>Disapprove</button>
                        </>}
                        {loan.status === "Approved" && (loan.repaymentSchedule ?? []).map((installment) => <button key={installment.installment} type="button" className={installment.paid ? "is-muted" : ""} disabled={busy === `${loan.id}-${installment.installment}`} onClick={() => void runAction(`${loan.id}-${installment.installment}`, async () => { await call(callables.installment, { loanId: loan.id, installment: installment.installment, paid: !installment.paid }); }, `Installment ${installment.installment} was updated.`)}>{installment.paid ? "Undo" : `Paid #${installment.installment}`}</button>)}
                      </div>
                    </td>
                  </tr>;
                })}
                {visibleLoans.length === 0 && <EmptyRow columns={11} text="No cash loans match this search." />}
              </tbody>
            </table>
            </div>
          </section>}

          {adminTab === "Cash Release" && <section className="tampohay-release-admin">
            <div className="tampohay-release-summary">
              <div><span>Interest + all penalties + registration fees (abc)</span><strong>{money(moneyPot.releasePool)}</strong></div>
              <div><span>Eligible shares (def)</span><strong>{releases.reduce((total, item) => total + item.shares, 0)}</strong></div>
              <div><span>Interest per share (ghi)</span><strong>{money(releases[0]?.perShareInterest ?? 0)}</strong></div>
              <div><span>Total cash release</span><strong>{money(releases.reduce((total, item) => total + item.totalRelease, 0))}</strong></div>
            </div>
            <p className="muted">Release pool (abc) includes loan interest, loan and contribution penalties, and registration fees. It is divided by eligible shares (def) to give interest per share (ghi). Click Calculate to apply the latest payroll dates to this year&apos;s release. Registrants must be approved before January 20 of {year} to qualify.</p>
            <button className="tampohay-primary" type="button" disabled={busy === "calculate-release"} onClick={() => void runAction("calculate-release", async () => { await call(callables.release, { year }); }, `Release calculation for ${year} was updated.`)}>{busy === "calculate-release" ? "Calculating…" : `Calculate ${year} release`}</button>
            <div className="tampohay-table-wrap">
              <table className="tampohay-table tampohay-release-table">
                <thead><tr><th>Name</th><th>Unit</th><th>Cash Release</th></tr></thead>
                <tbody>
                  {visibleReleases.map((item) => <tr key={item.id}><td>{item.name}</td><td>{item.unit}</td><td>{money(item.totalRelease)}</td></tr>)}
                  {visibleReleases.length === 0 && <EmptyRow columns={3} text={releases.length === 0 ? "No release has been calculated for this year." : "No releases match this search."} />}
                </tbody>
              </table>
            </div>
          </section>}

          {adminTab === "Money Pot" && <section className="tampohay-release-admin tampohay-money-pot">
            <div className="tampohay-money-pot-total">
              <span>Total Money Collection</span>
              <strong>{money(moneyPot.total)}</strong>
              <p>For {year}: paid contributions, approved loan interest, late contribution fees, loan overdue penalties, and fees from approved registrations.</p>
            </div>
            <div className="tampohay-money-pot-available">
              <div><span>Outstanding approved loan principal</span><strong>{moneyPotSummary?.year === year ? money(moneyPotSummary.outstandingLoanPrincipal) : "Loading…"}</strong></div>
              <div><span>Available for cash loans</span><strong>{availableCashLoanFunds === null ? "Loading…" : money(availableCashLoanFunds)}</strong></div>
              <p>Available for cash loans matches Total Money Collection. Outstanding approved loan principal is shown separately.</p>
            </div>
            <div className="tampohay-release-summary">
              <div><span>Paid contributions</span><strong>{money(moneyPot.paidContributions)}</strong></div>
              <div><span>Loan interest</span><strong>{money(moneyPot.loanInterest)}</strong></div>
              <div><span>Late contribution fees</span><strong>{money(moneyPot.contributionPenalties)}</strong></div>
              <div><span>Loan overdue penalties</span><strong>{money(moneyPot.overduePenalties)}</strong></div>
              <div><span>Registration fees (₱20 each)</span><strong>{money(moneyPot.registrationFees)}</strong></div>
            </div>
            <p className="muted">Registration fees include approved registrations only.</p>
          </section>}
        </> : <>
          {userTab === "myContribution" && <section className="tampohay-member-section"><h3>myContribution · {year}</h3>{hasApprovedRegistration ? <><p className="muted">Each share is ₱500 per quincena (₱1,000 per month). With {selectedRegistration.shares} share{selectedRegistration.shares === 1 ? "" : "s"}, each paid quincena contributes {money(selectedRegistration.shares * 500)} and the monthly total is {money(selectedRegistration.shares * 1000)}. A ₱30 late fee applies after two full days from the payroll date.</p><div className="tampohay-table-wrap"><table className="tampohay-table"><thead><tr><th>Month</th><th>1st–15th</th><th>16th–end</th><th>Total paid</th><th>Status</th></tr></thead><tbody>{monthNames.map((month, index) => {
            const first = contributions.find((item) => item.month === index + 1 && item.period === 1);
            const second = contributions.find((item) => item.month === index + 1 && item.period === 2);
            const total = (first?.paid ? first.amount : 0) + (second?.paid ? second.amount : 0);
            const complete = Boolean(first?.paid && second?.paid);
            const firstLatePenalty = first ? contributionLatePenalty(first, payrollDates, today) : 0;
            const secondLatePenalty = second ? contributionLatePenalty(second, payrollDates, today) : 0;
            return <tr key={month} className={complete ? "is-paid" : ""}>
              <td>{month}</td>
              <td><span className={first?.paid ? "tampohay-paid-label" : "tampohay-unpaid-label"}>{first?.paid ? "Paid" : "Unpaid"}</span>{firstLatePenalty > 0 && <span className="tampohay-late-fee">Late fee +{money(firstLatePenalty)}</span>}</td>
              <td><span className={second?.paid ? "tampohay-paid-label" : "tampohay-unpaid-label"}>{second?.paid ? "Paid" : "Unpaid"}</span>{secondLatePenalty > 0 && <span className="tampohay-late-fee">Late fee +{money(secondLatePenalty)}</span>}</td>
              <td>{money(total)}</td>
              <td><span className={`tampohay-status ${complete ? "status-approved" : "status-pending"}`}>{complete ? "Paid" : "Pending"}</span></td>
            </tr>;
          })}</tbody></table></div></> : <p className="muted">Your {year} registration must be approved before contributions appear here.</p>}</section>}

          {userTab === "myCashloan" && <section className="tampohay-member-section"><div className="tampohay-section-heading"><div><h3>myCashloan · {year}</h3><p className="muted">Apply for ₱500 to ₱100,000, subject to available funds. You must have at least one paid cash contribution for {year}. Monthly interest is 5% of the loan amount. An unpaid installment past its due date adds a ₱30 penalty.</p></div><button className="tampohay-primary" type="button" disabled={!hasApprovedRegistration || !hasPaidCashContribution || availableCashLoanFunds === null || availableCashLoanFunds < minimumLoanAmount || maxAvailableLoanTerm === 0} onClick={() => { setError(""); setLoanAmount(minimumLoanAmount); setLoanTerm(1); setLoanDialog("details"); }}>Apply for a Cash Loan</button></div>{loans.length ? <div className="tampohay-table-wrap"><table className="tampohay-table"><thead><tr><th>Loan amount</th><th>Term</th><th>Monthly</th><th>Interest</th><th>Overdue penalty</th><th>Total</th><th>Status</th></tr></thead><tbody>{loans.map((loan) => { const penalty = overdueInstallments(loan) * 30; return <tr key={loan.id}><td>{money(loan.amount)}</td><td>{loan.termMonths} month{loan.termMonths === 1 ? "" : "s"}</td><td>{money(loan.monthlyDue)}</td><td>{money(loan.interestAmount)}</td><td>{money(penalty)}</td><td>{money(loan.totalDue + penalty)}</td><td><span className={`tampohay-status status-${loan.status.toLowerCase()}`}>{loan.status}</span></td></tr>; })}</tbody></table></div> : <p className="muted">No cash loan applications for {year}.</p>}{!hasApprovedRegistration && <p className="tampohay-release-note">Your Tampohay registration must be approved before you can apply.</p>}{!loading && hasApprovedRegistration && !hasPaidCashContribution && <p className="tampohay-release-note">You must have at least one paid cash contribution for {year} before applying for a cash loan.</p>}{availableCashLoanFunds !== null && availableCashLoanFunds < minimumLoanAmount && <p className="tampohay-release-note">At least ₱500 in available cash loan funds is needed to apply.</p>}{maxAvailableLoanTerm === 0 && <p className="tampohay-release-note">A cash loan must be fully repaid by November 30, {year}. No repayment terms are available for this year.</p>}</section>}

          {userTab === "myRelease" && <section className="tampohay-member-section"><h3>myRelease · {year}</h3>{release ? <div className="tampohay-release-summary"><div><span>Share</span><strong>{release.shares}</strong></div><div><span>Release total interest</span><strong>{money(release.releaseInterest)}</strong></div><div><span>Paid contribution total</span><strong>{money(release.contributionTotal)}</strong></div><div><span>Total release</span><strong>{money(release.totalRelease)}</strong></div></div> : <p className="muted">The {year} annual release has not been calculated, or your shares were not active for the full January–December year.</p>}</section>}
        </>}
      </div>
    </div>

    {payHereDialog && <Dialog title="Pay Tampohay fees" className="tampohay-payment-modal" onClose={() => setPayHereDialog(false)}>
      <div className="tampohay-payment-body">
        <p>Scan this QR code to pay any Tampohay fees, including membership, contributions, penalties, and other charges.</p>
        <img className="tampohay-payment-qr" src="/QR.jpg" alt="Tampohay registration payment QR code" />
        <dl className="tampohay-payment-details">
          <div><dt>Account Name</dt><dd>James Rosales</dd></div>
          <div><dt>Account No.</dt><dd>1610 1302 820</dd></div>
        </dl>
        <button className="tampohay-primary" type="button" onClick={() => setPayHereDialog(false)}>Done</button>
      </div>
    </Dialog>}

    {descriptionsDialog && <Dialog title="Tampohay descriptions" className="tampohay-descriptions-modal" onClose={() => setDescriptionsDialog(false)}>
      <div className="tampohay-description-body">
        <p className="muted">Review the share costs, payment schedule, fees, cash loan terms, and annual release details before registering.</p>
        <section className="tampohay-description-section" aria-labelledby="tampohay-share-costs-title">
          <h4 id="tampohay-share-costs-title">Share contribution</h4>
          <div className="tampohay-table-wrap">
            <table className="tampohay-table tampohay-description-table">
              <thead><tr><th scope="col">Shares</th><th scope="col">Each quincena</th><th scope="col">Monthly total</th></tr></thead>
              <tbody>{[1, 2, 3, 4, 5].map((count) => <tr key={count}><td>{count} share{count === 1 ? "" : "s"}</td><td>{money(count * 500)}</td><td>{money(count * 1000)}</td></tr>)}</tbody>
            </table>
          </div>
        </section>
        <section className="tampohay-description-section" aria-labelledby="tampohay-membership-details-title">
          <h4 id="tampohay-membership-details-title">Membership and payment details</h4>
          <div className="tampohay-table-wrap">
            <table className="tampohay-table tampohay-description-details-table">
              <thead><tr><th scope="col">Item</th><th scope="col">Description</th></tr></thead>
              <tbody>
                <tr><td>Share limit</td><td>Each person may register a minimum of 1 share and a maximum of 5 shares for the selected year.</td></tr>
                <tr><td>Quincena periods</td><td>The 1st–15th and the 16th through the last day of each month.</td></tr>
                <tr><td>Payment due</td><td>Each quincena contribution is due within two days after its payroll date.</td></tr>
                <tr><td>Late contribution fee</td><td>₱30 for each unpaid quincena after two full days have passed from its payroll date.</td></tr>
                <tr><td>Registration fee</td><td>₱20 per registration, paid separately from share contributions.</td></tr>
                <tr><td>Cash loan access</td><td>Approved members may apply, subject to available funds and Super Admin review.</td></tr>
                <tr><td>Cash loan terms</td><td>Interest is 5% per month. Choose a 1 to 6 month term, with the final installment due no later than November 30 of the selected year.</td></tr>
                <tr><td>Overdue loan installment</td><td>A ₱30 fee applies to each monthly installment left unpaid after its due date.</td></tr>
                <tr><td>Annual release eligibility</td><td>Your registration must be approved before January 20 of the selected year.</td></tr>
                <tr><td>Annual release amount</td><td>Your paid contributions plus your share-based portion of the release pool. The pool includes loan interest, late fees, and registration fees.</td></tr>
              </tbody>
            </table>
          </div>
        </section>
      </div>
    </Dialog>}

    {registrationDialog && <Dialog title={registrationDialog === "shares" ? "Tampohay registration" : "Confirm registration"} onClose={() => setRegistrationDialog(null)}>
      {error && <p className="tampohay-message is-error" role="alert">{error}</p>}
      {registrationDialog === "shares" ? <form className="tampohay-dialog-body" onSubmit={submitRegistration}><p className="muted">Choose 1–5 shares. Each share costs ₱500 per quincena (₱1,000 per month). The ₱20 registration fee is paid separately.</p><label>Number of shares<select value={shareCount} onChange={(event) => setShareCount(Number(event.target.value))}>{[1, 2, 3, 4, 5].map((count) => <option key={count} value={count}>{count} · {money(count * 500)} per quincena · {money(count * 1000)} per month</option>)}</select></label><p className="tampohay-release-note">Quincena means the 1st–15th and 16th–end of the month. A ₱30 late fee applies to an unpaid quincena after two full days from payroll.</p><button className="tampohay-primary" type="submit">Register</button></form> : <div className="tampohay-dialog-body"><p>Confirm registration for {year} with {shareCount} share{shareCount === 1 ? "" : "s"}? Your contribution will be {money(shareCount * 500)} per quincena and {money(shareCount * 1000)} per month.</p><div className="tampohay-dialog-actions"><button type="button" className="tampohay-secondary" onClick={() => setRegistrationDialog("shares")}>Back</button><button type="button" className="tampohay-primary" disabled={busy === "register"} onClick={confirmRegistration}>{busy === "register" ? "Submitting…" : "Confirm registration"}</button></div></div>}
    </Dialog>}

    {loanDialog && <Dialog title={loanDialog === "details" ? "Apply for a cash loan" : "Confirm cash loan application"} onClose={() => setLoanDialog(null)}>
      {error && <p className="tampohay-message is-error" role="alert">{error}</p>}
      {loanDialog === "details" ? <div className="tampohay-dialog-body"><label>Loan amount (₱)<input type="number" min={minimumLoanAmount} max={Math.min(maximumLoanAmount, availableCashLoanFunds ?? maximumLoanAmount)} step="1" value={loanAmount} onChange={(event) => { setLoanAmount(Number(event.target.value)); setError(""); }} /></label><label>Loan term<select value={loanTerm} onChange={(event) => { setLoanTerm(Number(event.target.value)); setError(""); }}>{availableLoanTerms.map((term) => <option key={term} value={term}>{term} month{term === 1 ? "" : "s"}</option>)}</select></label><p className="tampohay-release-note">The final installment must be due by November 30, {year}.</p>{loanAmountInvalid && <p className="tampohay-message is-error" role="alert">Enter a loan amount from ₱500 to ₱100,000.</p>}{!hasPaidCashContribution && <p className="tampohay-message is-error" role="alert">At least one paid cash contribution for {year} is required before applying.</p>}{!loanAmountInvalid && loanExceedsAvailableFunds && availableCashLoanFunds !== null && <p className="tampohay-message is-error" role="alert">The requested amount exceeds available loan funds ({money(availableCashLoanFunds)}).</p>}<div className="tampohay-loan-estimate"><p>Monthly interest <strong>{money(loanAmount * 0.05)}</strong></p><p>Total interest <strong>{money(projectedInterest)}</strong></p><p>Estimated monthly payment <strong>{money(projectedMonthly)}</strong></p><p>Estimated total <strong>{money(projectedTotal)}</strong></p></div><p className="tampohay-release-note">A ₱30 overdue penalty applies to each monthly installment left unpaid after its due date.</p><button className="tampohay-primary" type="button" disabled={!hasApprovedRegistration || !hasPaidCashContribution || loanAmountInvalid || loanExceedsAvailableFunds || loanTerm > maxAvailableLoanTerm} onClick={() => setLoanDialog("confirm")}>Review application</button></div> : <div className="tampohay-dialog-body"><p>Apply for {money(loanAmount)} over {loanTerm} month{loanTerm === 1 ? "" : "s"}? Estimated total repayment is {money(projectedTotal)}, including {money(projectedInterest)} interest. The final installment must be due by November 30, {year}.</p><div className="tampohay-dialog-actions"><button type="button" className="tampohay-secondary" onClick={() => setLoanDialog("details")}>Back</button><button type="button" className="tampohay-primary" disabled={busy === "apply-loan" || !hasPaidCashContribution || loanAmountInvalid || loanExceedsAvailableFunds || loanTerm > maxAvailableLoanTerm} onClick={confirmLoan}>{busy === "apply-loan" ? "Submitting…" : "Confirm application"}</button></div></div>}
    </Dialog>}
    {registrationToDelete && <Dialog title="Delete Tampohay registration" onClose={() => setRegistrationToDelete(null)}>
      <div className="tampohay-dialog-body">
        <p>Delete {registrationToDelete.name}&apos;s {year} Tampohay registration?</p>
        {error && <p className="tampohay-message is-error" role="alert">{error}</p>}
        <div className="tampohay-dialog-actions">
          <button type="button" className="tampohay-secondary" onClick={() => setRegistrationToDelete(null)}>Cancel</button>
          <button type="button" className="tampohay-primary tampohay-delete-confirm" disabled={busy === `registration-${registrationToDelete.userId}`} onClick={() => void runAction(`registration-${registrationToDelete.userId}`, async () => { await call(callables.registrationStatus, { year, userId: registrationToDelete.userId, status: "Deleted" }); setRegistrationToDelete(null); }, `${registrationToDelete.name}'s registration was deleted.`)}>Delete registration</button>
        </div>
      </div>
    </Dialog>}
  </section>;
}

function EmptyRow({ columns, text }: { columns: number; text: string }) {
  return <tr><td colSpan={columns} className="tampohay-empty">{text}</td></tr>;
}

function Dialog({ title, children, onClose, className }: { title: string; children: ReactNode; onClose: () => void; className?: string }) {
  return <div className="tampohay-modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}><section className={`tampohay-modal${className ? ` ${className}` : ""}`} role="dialog" aria-modal="true" aria-labelledby="tampohay-dialog-title"><header><h3 id="tampohay-dialog-title">{title}</h3><button type="button" aria-label="Close" onClick={onClose}>×</button></header>{children}</section></div>;
}
