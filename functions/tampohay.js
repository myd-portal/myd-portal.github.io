function createTampohayFunctions({ onCall, HttpsError, db, FieldValue, Timestamp }) {
  const registrations = db.collection("tampohayRegistrations");
  const contributions = db.collection("tampohayContributions");
  const payrollDates = db.collection("tampohayPayrollDates");
  const loans = db.collection("tampohayLoans");
  const releases = db.collection("tampohayReleases");
  const rootSuperAdminEmail = "rjamescute2@gmail.com";
  const sharesPerMemberMin = 1;
  const sharesPerMemberMax = 5;
  const contributionPerShare = 500;
  const registrationFee = 20;
  const monthlyInterestRate = 0.05;
  const overduePenalty = 30;
  const minLoanAmount = 500;
  const maxLoanAmount = 100000;
  const minLoanTerm = 1;
  const maxLoanTerm = 6;

  function fail(code, message) {
    throw new HttpsError(code, message);
  }

  function currentManilaYear() {
    return Number(new Intl.DateTimeFormat("en", { timeZone: "Asia/Manila", year: "numeric" }).format(new Date()));
  }

  function manilaDateKey(date = new Date()) {
    const parts = new Intl.DateTimeFormat("en", {
      timeZone: "Asia/Manila",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(date);
    const part = (type) => parts.find((item) => item.type === type)?.value ?? "";
    return `${part("year")}-${part("month")}-${part("day")}`;
  }

  function addMonthsToDateKey(value, months) {
    const [year, month, day] = value.split("-").map(Number);
    const targetMonth = month - 1 + months;
    const targetYear = year + Math.floor(targetMonth / 12);
    const normalizedMonth = ((targetMonth % 12) + 12) % 12;
    const lastDay = new Date(Date.UTC(targetYear, normalizedMonth + 1, 0)).getUTCDate();
    return `${targetYear}-${String(normalizedMonth + 1).padStart(2, "0")}-${String(Math.min(day, lastDay)).padStart(2, "0")}`;
  }

  function addDaysToDateKey(value, days) {
    const [year, month, day] = value.split("-").map(Number);
    return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
  }

  function payrollDateId(year, month, period) {
    return `${year}_${String(month).padStart(2, "0")}_${period}`;
  }

  function timestampDateKey(value) {
    if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
    const date = value?.toDate?.() ?? (value instanceof Date ? value : typeof value === "string" ? new Date(value) : null);
    return date && !Number.isNaN(date.getTime()) ? manilaDateKey(date) : "";
  }

  function lateContributionPenalty(contributionRows, payrollRows, activeUserIds, today = manilaDateKey()) {
    const schedules = new Map(payrollRows.map((record) => [`${record.month}_${record.period}`, record]));
    return money(contributionRows.reduce((total, contribution) => {
      if (!activeUserIds.has(contribution.userId)) return total;
      const schedule = schedules.get(`${contribution.month}_${contribution.period}`);
      if (!schedule?.payrollDate) return total;
      const penaltyStarts = addDaysToDateKey(schedule.payrollDate, 3);
      if (contribution.paid) {
        const paidDate = timestampDateKey(contribution.paidAt);
        return total + (paidDate && paidDate >= penaltyStarts ? 30 : 0);
      }
      return total + (today >= penaltyStarts ? 30 : 0);
    }, 0));
  }

  function outstandingLoanPrincipal(loan) {
    if (loan.status !== "Approved") return 0;
    const amountCents = Math.max(0, Math.round(Number(loan.amount || 0) * 100));
    const termMonths = Math.max(1, Math.trunc(Number(loan.termMonths) || 1));
    const basePrincipalCents = Math.floor(amountCents / termMonths);
    const principalCentsByInstallment = (installment) => installment === termMonths
      ? amountCents - basePrincipalCents * (termMonths - 1)
      : basePrincipalCents;
    const principalPaidCents = (loan.repaymentSchedule ?? [])
      .filter((installment) => installment.paid)
      .reduce((total, installment) => total + principalCentsByInstallment(Number(installment.installment)), 0);
    return money(Math.max(0, amountCents - principalPaidCents) / 100);
  }

  async function calculateMoneyPot(year, transaction) {
    const queries = [
      registrations.where("year", "==", year),
      contributions.where("year", "==", year),
      loans.where("year", "==", year),
      payrollDates.where("year", "==", year),
    ];
    const [registrationSnapshot, contributionSnapshot, loanSnapshot, payrollSnapshot] = await Promise.all(
      queries.map((item) => transaction ? transaction.get(item) : item.get()),
    );
    const registrationRows = registrationSnapshot.docs.map((item) => item.data());
    const contributionRows = contributionSnapshot.docs.map((item) => item.data());
    const loanRows = loanSnapshot.docs.map((item) => item.data());
    const payrollRows = payrollSnapshot.docs.map((item) => item.data());
    const activeUserIds = new Set(registrationRows.filter((record) => record.status === "Approved").map((record) => record.userId));
    const paidContributionTotal = money(contributionRows.reduce((total, item) => total + (item.paid ? Number(item.amount || 0) : 0), 0));
    const loanInterestTotal = money(loanRows.reduce((total, loan) => total + (loan.status === "Approved" ? Number(loan.interestAmount || 0) : 0), 0));
    const loanPenaltyTotal = money(loanRows.reduce((total, loan) => total + (loan.status === "Approved" ? overdueCount(loan) * overduePenalty : 0), 0));
    const contributionPenaltyTotal = lateContributionPenalty(contributionRows, payrollRows, activeUserIds);
    const registrationFeeTotal = money(registrationRows.reduce((total, record) => total + (record.status === "Approved" ? Number(record.registrationFeeAmount ?? registrationFee) : 0), 0));
    const totalMoneyCollection = money(paidContributionTotal + loanInterestTotal + loanPenaltyTotal + contributionPenaltyTotal + registrationFeeTotal);
    const outstandingLoanPrincipalTotal = money(loanRows.reduce((total, loan) => total + outstandingLoanPrincipal(loan), 0));
    return {
      registrationRows,
      contributionRows,
      loanRows,
      payrollRows,
      paidContributionTotal,
      loanInterestTotal,
      loanPenaltyTotal,
      contributionPenaltyTotal,
      registrationFeeTotal,
      totalMoneyCollection,
      outstandingLoanPrincipal: outstandingLoanPrincipalTotal,
      availableFunds: totalMoneyCollection,
    };
  }

  function money(value) {
    return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
  }

  async function requireApprovedUser(request) {
    if (!request.auth || request.auth.token.email_verified !== true) {
      fail("unauthenticated", "Sign in with a verified email to use myTampohay.");
    }
    const profileSnapshot = await db.collection("users").doc(request.auth.uid).get();
    if (!profileSnapshot.exists) fail("permission-denied", "Your approved My Desk profile is required.");
    const profile = profileSnapshot.data();
    if (![undefined, null, "Approved"].includes(profile.accountStatus)) {
      fail("permission-denied", "Only approved My Desk accounts can use myTampohay.");
    }
    return { uid: request.auth.uid, email: request.auth.token.email ?? "", profile };
  }

  async function requireSuperadmin(request) {
    const user = await requireApprovedUser(request);
    if (user.email.toLowerCase() !== rootSuperAdminEmail && user.profile.accountRole !== "superadmin") {
      fail("permission-denied", "Only the Super Admin can manage myTampohay records.");
    }
    return user;
  }

  function normalizeYear(value, { allowPast = false } = {}) {
    const year = Number(value);
    const currentYear = currentManilaYear();
    if (!Number.isInteger(year) || year < currentYear - (allowPast ? 10 : 0) || year > currentYear + 1) {
      fail("invalid-argument", "Choose the current Tampohay year or the next year.");
    }
    return year;
  }

  function registrationId(year, uid) {
    return `${year}_${uid}`;
  }

  function contributionId(year, uid, month, period) {
    return `${year}_${uid}_${String(month).padStart(2, "0")}_${period}`;
  }

  function profileName(profile, authName) {
    const direct = [profile.name, profile.fullName, authName].find((value) => typeof value === "string" && value.trim());
    if (direct) return direct.trim().slice(0, 120);
    const parts = [profile.firstName, profile.middleName, profile.lastName, profile.suffix].filter((value) => typeof value === "string" && value.trim());
    return parts.join(" ").trim().slice(0, 120) || "My Desk user";
  }

  function overdueCount(loan, today = manilaDateKey()) {
    return (loan.repaymentSchedule ?? []).filter((installment) => !installment.paid && installment.dueDate < today).length;
  }

  function buildLoanSchedule(approvedAt, termMonths, totalDue) {
    const firstDueDate = addMonthsToDateKey(manilaDateKey(approvedAt), 1);
    const totalCents = Math.round(totalDue * 100);
    const baseCents = Math.floor(totalCents / termMonths);
    let allocatedCents = 0;
    return Array.from({ length: termMonths }, (_, index) => {
      const installmentCents = index === termMonths - 1 ? totalCents - allocatedCents : baseCents;
      allocatedCents += installmentCents;
      return {
        installment: index + 1,
        dueDate: addMonthsToDateKey(firstDueDate, index),
        amount: money(installmentCents / 100),
        paid: false,
        paidAt: null,
      };
    });
  }

  function maxLoanTermForYear(year, startDate = manilaDateKey()) {
    const latestDueDate = `${year}-11-30`;
    const firstDueDate = addMonthsToDateKey(startDate, 1);
    let maxTerm = 0;
    for (let term = minLoanTerm; term <= maxLoanTerm; term += 1) {
      if (addMonthsToDateKey(firstDueDate, term - 1) > latestDueDate) break;
      maxTerm = term;
    }
    return maxTerm;
  }

  const registerTampohay = onCall({ region: "asia-southeast1" }, async (request) => {
    const user = await requireApprovedUser(request);
    const year = normalizeYear(request.data?.year);
    const shares = Number(request.data?.shares);
    if (!Number.isInteger(shares) || shares < sharesPerMemberMin || shares > sharesPerMemberMax) {
      fail("invalid-argument", `Choose between ${sharesPerMemberMin} and ${sharesPerMemberMax} shares.`);
    }
    const ref = registrations.doc(registrationId(year, user.uid));
    await db.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(ref);
      if (snapshot.exists) {
        fail("failed-precondition", "A registration already exists for this year.");
      }
      const profile = user.profile;
      transaction.set(ref, {
        userId: user.uid,
        year,
        name: profileName(profile, request.auth.token.name),
        unit: String(profile.unit ?? profile.assignment ?? "").trim().slice(0, 120) || "Not specified",
        shares,
        contributionPerShare,
        registrationFeeAmount: registrationFee,
        status: "Pending",
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
        approvedAt: null,
      });
    });
    return { registered: true, status: "Pending" };
  });

  const setTampohayRegistrationStatus = onCall({ region: "asia-southeast1" }, async (request) => {
    await requireSuperadmin(request);
    const year = normalizeYear(request.data?.year, { allowPast: true });
    const uid = typeof request.data?.userId === "string" ? request.data.userId : "";
    const status = request.data?.status;
    if (!uid || !["Approved", "Pending", "Deleted"].includes(status)) fail("invalid-argument", "The registration update is invalid.");
    const ref = registrations.doc(registrationId(year, uid));
    await db.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(ref);
      if (!snapshot.exists) fail("not-found", "The Tampohay registration was not found.");
      const record = snapshot.data();
      const contributionRefs = status === "Approved"
        ? Array.from({ length: 24 }, (_, index) => contributions.doc(contributionId(year, uid, Math.floor(index / 2) + 1, (index % 2) + 1)))
        : [];
      const existingContributions = await Promise.all(contributionRefs.map((contributionRef) => transaction.get(contributionRef)));
      transaction.update(ref, {
        status,
        approvedAt: status === "Approved" ? (record.status === "Approved" && record.approvedAt ? record.approvedAt : FieldValue.serverTimestamp()) : null,
        updatedAt: FieldValue.serverTimestamp(),
      });
      if (status === "Approved") {
        contributionRefs.forEach((contributionRef, index) => {
          if (existingContributions[index].exists) return;
          const month = Math.floor(index / 2) + 1;
          const period = (index % 2) + 1;
          transaction.set(contributionRef, {
            userId: uid,
            year,
            month,
            period,
            amount: record.shares * contributionPerShare,
            paid: false,
            paidAt: null,
            paidBy: null,
            createdAt: FieldValue.serverTimestamp(),
          });
        });
      }
    });
    return { updated: true, status };
  });

  const setTampohayContributionPaid = onCall({ region: "asia-southeast1" }, async (request) => {
    const admin = await requireSuperadmin(request);
    const year = normalizeYear(request.data?.year, { allowPast: true });
    const uid = typeof request.data?.userId === "string" ? request.data.userId : "";
    const month = Number(request.data?.month);
    const period = Number(request.data?.period);
    const paid = request.data?.paid;
    if (!uid || !Number.isInteger(month) || month < 1 || month > 12 || ![1, 2].includes(period) || typeof paid !== "boolean") {
      fail("invalid-argument", "The contribution update is invalid.");
    }
    const ref = contributions.doc(contributionId(year, uid, month, period));
    const snapshot = await ref.get();
    if (!snapshot.exists) fail("not-found", "The contribution period was not found.");
    await ref.update({ paid, paidAt: paid ? FieldValue.serverTimestamp() : null, paidBy: paid ? admin.uid : null });
    return { updated: true, paid };
  });

  const getTampohayPayrollDates = onCall({ region: "asia-southeast1" }, async (request) => {
    await requireApprovedUser(request);
    const year = normalizeYear(request.data?.year, { allowPast: true });
    const snapshot = await payrollDates.where("year", "==", year).get();
    return snapshot.docs.map((item) => ({ id: item.id, ...item.data() }))
      .sort((left, right) => left.month - right.month || left.period - right.period);
  });

  const setTampohayPayrollDate = onCall({ region: "asia-southeast1" }, async (request) => {
    const admin = await requireSuperadmin(request);
    const year = normalizeYear(request.data?.year, { allowPast: true });
    const month = Number(request.data?.month);
    const period = Number(request.data?.period);
    const payrollDate = typeof request.data?.payrollDate === "string" ? request.data.payrollDate : "";
    const dateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(payrollDate);
    if (!Number.isInteger(month) || month < 1 || month > 12 || ![1, 2].includes(period)
      || !dateMatch
      || new Date(`${payrollDate}T00:00:00.000Z`).toISOString().slice(0, 10) !== payrollDate) {
      fail("invalid-argument", "Choose a valid payroll date for the selected quincena.");
    }
    const record = { year, month, period, payrollDate, updatedAt: FieldValue.serverTimestamp(), updatedBy: admin.uid };
    const id = payrollDateId(year, month, period);
    await payrollDates.doc(id).set(record);
    return { updated: true, schedule: { id, year, month, period, payrollDate } };
  });

  const getTampohayMoneyPot = onCall({ region: "asia-southeast1" }, async (request) => {
    await requireApprovedUser(request);
    const year = normalizeYear(request.data?.year, { allowPast: true });
    const totals = await calculateMoneyPot(year);
    return { year, totalMoneyCollection: totals.totalMoneyCollection, outstandingLoanPrincipal: totals.outstandingLoanPrincipal, availableFunds: totals.availableFunds };
  });

  const applyTampohayLoan = onCall({ region: "asia-southeast1" }, async (request) => {
    const user = await requireApprovedUser(request);
    const year = normalizeYear(request.data?.year);
    const amount = money(Number(request.data?.amount));
    const termMonths = Number(request.data?.termMonths);
    if (!Number.isFinite(amount) || amount < minLoanAmount || amount > maxLoanAmount) {
      fail("invalid-argument", `Enter a cash loan amount from ₱${minLoanAmount.toLocaleString("en-PH")} to ₱${maxLoanAmount.toLocaleString("en-PH")}.`);
    }
    const maxAllowedTerm = maxLoanTermForYear(year);
    if (!Number.isInteger(termMonths) || termMonths < minLoanTerm || termMonths > maxAllowedTerm) {
      fail("invalid-argument", maxAllowedTerm === 0
        ? `No repayment term is available. The final installment must be due by November 30, ${year}.`
        : `Choose a repayment term from 1 to ${maxAllowedTerm} month${maxAllowedTerm === 1 ? "" : "s"} so the final installment is due by November 30, ${year}.`);
    }
    const registrationRef = registrations.doc(registrationId(year, user.uid));
    const registrationSnapshot = await registrationRef.get();
    if (!registrationSnapshot.exists || registrationSnapshot.data().status !== "Approved") {
      fail("failed-precondition", "Your Tampohay registration must be approved before applying for a loan.");
    }
    const moneyPot = await calculateMoneyPot(year);
    if (!moneyPot.contributionRows.some((contribution) => contribution.userId === user.uid && contribution.paid)) {
      fail("failed-precondition", `At least one paid cash contribution for ${year} is required before applying for a loan.`);
    }
    if (amount > moneyPot.availableFunds) {
      fail("failed-precondition", `Insufficient Money Pot funds. Available for a cash loan: ₱${moneyPot.availableFunds.toFixed(2)}.`);
    }
    const interestAmount = money(amount * monthlyInterestRate * termMonths);
    const totalDue = money(amount + interestAmount);
    const loanRef = loans.doc();
    await loanRef.set({
      userId: user.uid,
      year,
      name: registrationSnapshot.data().name,
      unit: registrationSnapshot.data().unit,
      amount,
      termMonths,
      monthlyInterestRate,
      interestAmount,
      monthlyDue: money(totalDue / termMonths),
      totalDue,
      overduePenaltyPerInstallment: overduePenalty,
      status: "Pending",
      repaymentSchedule: [],
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
      approvedAt: null,
      reviewedBy: null,
    });
    return { loanId: loanRef.id, status: "Pending", interestAmount, totalDue, monthlyDue: money(totalDue / termMonths) };
  });

  const reviewTampohayLoan = onCall({ region: "asia-southeast1" }, async (request) => {
    const admin = await requireSuperadmin(request);
    const loanId = typeof request.data?.loanId === "string" ? request.data.loanId : "";
    const status = request.data?.status;
    if (!loanId || !["Approved", "Disapproved"].includes(status)) fail("invalid-argument", "The loan decision is invalid.");
    const ref = loans.doc(loanId);
    await db.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(ref);
      if (!snapshot.exists) fail("not-found", "The Tampohay loan was not found.");
      const loan = snapshot.data();
      if (loan.status !== "Pending") fail("failed-precondition", "Only pending loans can be reviewed.");
      const approvedAt = Timestamp.now();
      if (status === "Approved") {
        const maxAllowedTerm = maxLoanTermForYear(Number(loan.year), manilaDateKey(approvedAt.toDate()));
        if (!Number.isInteger(loan.termMonths) || loan.termMonths < minLoanTerm || loan.termMonths > maxAllowedTerm) {
          fail("failed-precondition", `This loan term would extend beyond November 30, ${loan.year}. Ask the member to reapply with a shorter term.`);
        }
        const moneyPot = await calculateMoneyPot(Number(loan.year), transaction);
        if (!moneyPot.contributionRows.some((contribution) => contribution.userId === loan.userId && contribution.paid)) {
          fail("failed-precondition", `At least one paid cash contribution for ${loan.year} is required before a loan can be approved.`);
        }
        if (Number(loan.amount) > moneyPot.availableFunds) {
          fail("failed-precondition", `Insufficient Money Pot funds. Available for a cash loan: ₱${moneyPot.availableFunds.toFixed(2)}.`);
        }
      }
      transaction.update(ref, {
        status,
        approvedAt: status === "Approved" ? approvedAt : null,
        repaymentSchedule: status === "Approved" ? buildLoanSchedule(approvedAt.toDate(), loan.termMonths, loan.totalDue) : [],
        reviewedBy: admin.uid,
        updatedAt: FieldValue.serverTimestamp(),
      });
    });
    return { updated: true, status };
  });

  const setTampohayLoanInstallmentPaid = onCall({ region: "asia-southeast1" }, async (request) => {
    const admin = await requireSuperadmin(request);
    const loanId = typeof request.data?.loanId === "string" ? request.data.loanId : "";
    const installmentNumber = Number(request.data?.installment);
    const paid = request.data?.paid;
    if (!loanId || !Number.isInteger(installmentNumber) || installmentNumber < 1 || typeof paid !== "boolean") {
      fail("invalid-argument", "The installment update is invalid.");
    }
    const ref = loans.doc(loanId);
    await db.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(ref);
      if (!snapshot.exists) fail("not-found", "The Tampohay loan was not found.");
      const loan = snapshot.data();
      if (loan.status !== "Approved") fail("failed-precondition", "Only approved loans can record installments.");
      const schedule = [...(loan.repaymentSchedule ?? [])];
      const index = schedule.findIndex((entry) => entry.installment === installmentNumber);
      if (index < 0) fail("not-found", "The installment was not found.");
      schedule[index] = { ...schedule[index], paid, paidAt: paid ? Timestamp.now() : null, paidBy: paid ? admin.uid : null };
      transaction.update(ref, { repaymentSchedule: schedule, updatedAt: FieldValue.serverTimestamp() });
    });
    return { updated: true, paid };
  });

  const calculateTampohayRelease = onCall({ region: "asia-southeast1", timeoutSeconds: 120 }, async (request) => {
    await requireSuperadmin(request);
    const year = normalizeYear(request.data?.year, { allowPast: true });
    const approvalDeadline = Date.parse(`${year}-01-20T00:00:00+08:00`);
    const [registrationSnapshot, contributionSnapshot, loanSnapshot, payrollSnapshot] = await Promise.all([
      registrations.where("year", "==", year).get(),
      contributions.where("year", "==", year).get(),
      loans.where("year", "==", year).get(),
      payrollDates.where("year", "==", year).get(),
    ]);
    const eligibleRegistrations = registrationSnapshot.docs
      .map((snapshot) => ({ id: snapshot.id, ...snapshot.data() }))
      .filter((record) => record.status === "Approved" && record.approvedAt?.toMillis?.() < approvalDeadline);
    const eligibleIds = new Set(eligibleRegistrations.map((record) => record.userId));
    const shareTotal = eligibleRegistrations.reduce((total, record) => total + Number(record.shares || 0), 0);
    const paidContributions = new Map();
    for (const snapshot of contributionSnapshot.docs) {
      const contribution = snapshot.data();
      if (contribution.paid && eligibleIds.has(contribution.userId)) {
        paidContributions.set(contribution.userId, (paidContributions.get(contribution.userId) ?? 0) + Number(contribution.amount || 0));
      }
    }
    let interestTotal = 0;
    let penaltyTotal = 0;
    const today = manilaDateKey();
    for (const snapshot of loanSnapshot.docs) {
      const loan = snapshot.data();
      if (loan.status !== "Approved") continue;
      interestTotal += Number(loan.interestAmount || 0);
      penaltyTotal += overdueCount(loan, today) * overduePenalty;
    }
    interestTotal = money(interestTotal);
    penaltyTotal = money(penaltyTotal);
    const activeUserIds = new Set(registrationSnapshot.docs.map((snapshot) => snapshot.data())
      .filter((record) => record.status === "Approved").map((record) => record.userId));
    const contributionPenaltyTotal = lateContributionPenalty(
      contributionSnapshot.docs.map((snapshot) => snapshot.data()),
      payrollSnapshot.docs.map((snapshot) => snapshot.data()),
      activeUserIds,
    );
    const registrationFeeTotal = money(registrationSnapshot.docs.reduce((total, snapshot) => {
      const record = snapshot.data();
      return total + (record.status === "Approved" ? Number(record.registrationFeeAmount ?? registrationFee) : 0);
    }, 0));
    const releasePool = money(interestTotal + penaltyTotal + contributionPenaltyTotal + registrationFeeTotal);
    const perShareInterest = shareTotal > 0 ? money(releasePool / shareTotal) : 0;
    const rows = eligibleRegistrations.map((record) => {
      const releaseInterest = money(perShareInterest * Number(record.shares || 0));
      return {
        userId: record.userId,
        name: record.name,
        unit: record.unit,
        shares: Number(record.shares || 0),
        contributionTotal: money(paidContributions.get(record.userId) ?? 0),
        releaseInterest,
        totalRelease: money((paidContributions.get(record.userId) ?? 0) + releaseInterest),
      };
    });
    const currentReleaseSnapshot = await releases.where("year", "==", year).get();
    const operations = [
      ...currentReleaseSnapshot.docs.map((snapshot) => ({ type: "delete", ref: snapshot.ref })),
      ...rows.map((row) => ({ type: "set", ref: releases.doc(`${year}_${row.userId}`), row })),
    ];
    for (let offset = 0; offset < operations.length; offset += 450) {
      const batch = db.batch();
      operations.slice(offset, offset + 450).forEach((operation) => {
        if (operation.type === "delete") batch.delete(operation.ref);
        else batch.set(operation.ref, {
          ...operation.row,
          year,
          userId: operation.row.userId,
          releasePool: releasePool,
          perShareInterest,
          interestTotal,
          penaltyTotal,
          contributionPenaltyTotal,
          registrationFeeTotal,
          calculatedAt: FieldValue.serverTimestamp(),
        });
      });
      await batch.commit();
    }
    return { calculated: true, year, shareTotal, releasePool, perShareInterest, interestTotal, penaltyTotal, contributionPenaltyTotal, registrationFeeTotal, eligibleCount: rows.length };
  });

  return {
    registerTampohay,
    setTampohayRegistrationStatus,
    setTampohayContributionPaid,
    getTampohayPayrollDates,
    setTampohayPayrollDate,
    getTampohayMoneyPot,
    applyTampohayLoan,
    reviewTampohayLoan,
    setTampohayLoanInstallmentPaid,
    calculateTampohayRelease,
  };
}

export { createTampohayFunctions };
