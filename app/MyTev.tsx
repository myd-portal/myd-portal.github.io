"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { collection, deleteDoc, doc, getDoc, getDocs, query, serverTimestamp, where, writeBatch } from "firebase/firestore";
import type { User } from "firebase/auth";
import { db } from "@/lib/firebase";
import NameSearchSelect from "./NameSearchSelect";
import { accountProfileSelection, accountTevDivision } from "@/lib/account-profile";
import { isApprovedAdminAccount, isEligiblePersonnelAccount } from "@/lib/personnel";
import { loadPdfTools } from "@/lib/pdf-tools";
import { makeDocumentNotification } from "@/lib/document-notifications";
import {
  blankTevItinerary,
  blankTevItineraryRow,
  blankTevTravelReference,
  defaultTevCertificationOfTravel,
  isTevCenrrTransportationMeans,
  isTevTransportationAmountRequired,
  loadTevRegionRates,
  formatTevAmount,
  formatTevDateRange,
  formatTaxIdentificationNo,
  maxItineraryRows,
  tevClaims,
  tevDivisions,
  tevEvidenceOptions,
  tevOfficialStations,
  perDiemForClaims,
  additionalTevEvidenceFromLegacyValue,
  tevTransportationMeans,
  totalsForRecord,
  isTevStillRow,
  normalizeTevTransportationMeansForEditor,
  type MyTevRecord,
  type TevDivision,
  type TevCertificationOfTravel,
  type TevItinerary,
  type TevItineraryRow,
  type TevProfile,
  type TevOfficialStation,
  type TevTravelReference,
  type TevRegionRate,
} from "@/lib/mytev";
import DeleteConfirmation from "./DeleteConfirmation";
import MyTevDocuments from "./MyTevDocuments";
import RecordPagination, { useRecordPagination } from "./RecordPagination";
import "./mytev-large.css";
import "./mytev-mobile.css";

const maxTravelReferences = 8;
const maxItineraries = 8;
const maxTevPersonnel = 18;
type TevPersonnel = { userId: string; profile: TevProfile; recordProfile: TevProfile; office: string; profileComplete: boolean; adminAccount: boolean };
type TevPersonnelDraft = { key: string; userId: string; travelReferences: TevTravelReference[] };
function localMonthValue() {
  const today = new Date();
  return `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}`;
}

function monthLabel(value: string) {
  if (!/^\d{4}-\d{2}$/.test(value)) return value;
  return new Intl.DateTimeFormat("en-PH", { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(`${value}-01T00:00:00Z`));
}

function monthDateBounds(value: string) {
  const match = /^(\d{4})-(\d{2})$/.exec(value);
  if (!match) return null;
  const monthNumber = Number(match[2]);
  if (monthNumber < 1 || monthNumber > 12) return null;
  const nextMonth = new Date(`${value}-01T00:00:00.000Z`);
  nextMonth.setUTCMonth(nextMonth.getUTCMonth() + 1);
  nextMonth.setUTCDate(0);
  const lastDay = nextMonth.getUTCDate();
  return { first: `${value}-01`, last: `${value}-${String(lastDay).padStart(2, "0")}` };
}

function dateMonth(value: string) {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) ? value.slice(0, 7) : "";
}

function dateMonthStart(value: string) {
  const match = /^(\d{4})-(\d{2})$/.exec(value);
  if (!match) return localMonthValue();
  const monthNumber = Number(match[2]);
  return monthNumber >= 1 && monthNumber <= 12 ? value : localMonthValue();
}

function formatDateInput(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return "";
  const [year, month, day] = value.split("-").map(Number);
  return `${String(month).padStart(2, "0")}/${String(day).padStart(2, "0")}/${year}`;
}

function parseDateInput(value: string) {
  const normalized = value.trim();
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(normalized);
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(normalized);
  const year = Number(iso?.[1] ?? us?.[3]);
  const month = Number(iso?.[2] ?? us?.[1]);
  const day = Number(iso?.[3] ?? us?.[2]);
  if (!year || month < 1 || month > 12 || day < 1 || day > 31) return "";
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return "";
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function MonthAwareDateInput({ value, month, label, minDate, required, onChange }: { value: string; month: string; label: string; minDate?: string; required?: boolean; onChange: (value: string) => void }) {
  const wrapperRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(() => formatDateInput(value));
  const earliestViewMonth = dateMonth(minDate ?? "");
  const [viewMonth, setViewMonth] = useState(() => {
    const selectedMonth = dateMonth(value) || dateMonthStart(month);
    return earliestViewMonth && selectedMonth < earliestViewMonth ? earliestViewMonth : selectedMonth;
  });
  const visibleMonth = earliestViewMonth && viewMonth < earliestViewMonth ? earliestViewMonth : viewMonth;

  useEffect(() => {
    setDraft(formatDateInput(value));
  }, [value]);

  useEffect(() => {
    if (!open) return;
    const selectedMonth = dateMonth(value) || dateMonthStart(month);
    setViewMonth(earliestViewMonth && selectedMonth < earliestViewMonth ? earliestViewMonth : selectedMonth);
  }, [open, value, month, earliestViewMonth]);

  useEffect(() => {
    if (!open) return;
    function closeOnOutsidePointer(event: PointerEvent) {
      if (!wrapperRef.current?.contains(event.target as Node)) setOpen(false);
    }
    document.addEventListener("pointerdown", closeOnOutsidePointer);
    return () => document.removeEventListener("pointerdown", closeOnOutsidePointer);
  }, [open]);

  const [year, monthNumber] = visibleMonth.split("-").map(Number);
  const firstDayOffset = new Date(Date.UTC(year, monthNumber - 1, 1)).getUTCDay();
  const daysInMonth = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
  const days = Array.from({ length: 42 }, (_, index) => {
    const day = index - firstDayOffset + 1;
    return day >= 1 && day <= daysInMonth ? day : null;
  });
  const monthTitle = new Intl.DateTimeFormat("en-PH", { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(Date.UTC(year, monthNumber - 1, 1)));

  function changeViewMonth(offset: number) {
    const next = new Date(Date.UTC(year, monthNumber - 1 + offset, 1));
    const nextMonth = `${next.getUTCFullYear()}-${String(next.getUTCMonth() + 1).padStart(2, "0")}`;
    if (earliestViewMonth && nextMonth < earliestViewMonth) return;
    setViewMonth(nextMonth);
  }

  function selectDate(date: string) {
    if (minDate && date < minDate) return;
    setDraft(formatDateInput(date));
    onChange(date);
    setOpen(false);
  }

  function updateDraft(input: string) {
    setDraft(input);
    if (!input.trim()) {
      onChange("");
      return;
    }
    const parsed = parseDateInput(input);
    if (parsed && (!minDate || parsed >= minDate)) onChange(parsed);
  }

  return <div className="mytev-date-picker" ref={wrapperRef}>
    <div className="mytev-date-picker-field">
      <input type="text" inputMode="numeric" placeholder="MM/DD/YYYY" value={draft} required={required} aria-label={label} aria-haspopup="dialog" aria-expanded={open} title="Enter a date as MM/DD/YYYY or choose it from the calendar" onFocus={() => setOpen(true)} onClick={() => setOpen(true)} onChange={(event) => updateDraft(event.target.value)} onBlur={() => setDraft(formatDateInput(value))} onKeyDown={(event) => { if (event.key === "Escape") setOpen(false); }} />
      <button type="button" className="mytev-date-picker-trigger" aria-label={`Choose ${label.toLowerCase()}`} aria-expanded={open} onClick={() => setOpen(true)}><svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="5" width="18" height="16" rx="2" /><path d="M16 3v4M8 3v4M3 10h18" /></svg></button>
    </div>
    {open && <div className="mytev-date-picker-popover" role="dialog" aria-label={`Choose ${label.toLowerCase()}`}>
      <div className="mytev-date-picker-toolbar"><button type="button" aria-label="Previous month" disabled={Boolean(earliestViewMonth && visibleMonth <= earliestViewMonth)} onClick={() => changeViewMonth(-1)}>‹</button><strong>{monthTitle}</strong><button type="button" aria-label="Next month" onClick={() => changeViewMonth(1)}>›</button></div>
      <div className="mytev-date-picker-weekdays" aria-hidden="true">{["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"].map((day) => <span key={day}>{day}</span>)}</div>
      <div className="mytev-date-picker-days">{days.map((day, index) => {
        if (!day) return <span key={`empty-${index}`} aria-hidden="true" />;
        const date = `${visibleMonth}-${String(day).padStart(2, "0")}`;
        const disabled = Boolean(minDate && date < minDate);
        return <button type="button" key={date} disabled={disabled} className={value === date ? "is-selected" : undefined} aria-label={new Intl.DateTimeFormat("en-PH", { dateStyle: "full", timeZone: "UTC" }).format(new Date(`${date}T00:00:00Z`))} aria-pressed={value === date} onClick={() => selectDate(date)}>{day}</button>;
      })}</div>
    </div>}
  </div>;
}

function TravelReferenceEditor({ references, month, title, description, labelPrefix, saving, onAdd, onUpdate, onRemove }: {
  references: TevTravelReference[];
  month: string;
  title: string;
  description: string;
  labelPrefix: string;
  saving: boolean;
  onAdd: () => void;
  onUpdate: (index: number, changes: Partial<TevTravelReference>) => void;
  onRemove: (index: number) => void;
}) {
  return <>
    <div className="mytev-form-group-heading"><div><h3>{title}</h3><p>{description}</p></div><button type="button" className="ghost-button mytev-add-reference" disabled={saving || references.length >= maxTravelReferences} onClick={onAdd}>Add reference</button></div>
    <div className="mytev-reference-list">{references.map((reference, index) => {
      const referenceLabel = `${labelPrefix} reference ${index + 1}`;
      return <fieldset className="mytev-reference-row" key={`${labelPrefix}-travel-reference-${index}`}><legend>Travel reference {index + 1}</legend>
        <label>Travel No.<input aria-label={`${referenceLabel} Travel No.`} value={reference.travelOrderNo} onChange={(event) => onUpdate(index, { travelOrderNo: event.target.value })} maxLength={40} disabled={saving} /></label>
        <div className="mytev-date-field mytev-reference-to-date"><span>TO Date (Records Unit)</span><MonthAwareDateInput label={`${referenceLabel} TO Date (Records Unit)`} month={month} value={reference.toDateRecordsUnit} onChange={(value) => onUpdate(index, { toDateRecordsUnit: value })} /></div>
        <div className="mytev-date-field"><span>Date From</span><MonthAwareDateInput label={`${referenceLabel} Date From`} month={month} value={reference.dateFrom} onChange={(value) => {
          const dateTo = reference.dateTo && (!value || reference.dateTo >= value) ? reference.dateTo : "";
          onUpdate(index, { dateFrom: value, dateTo });
        }} /></div>
        <div className="mytev-date-field"><span>Date To</span><MonthAwareDateInput label={`${referenceLabel} Date To`} month={month} minDate={reference.dateFrom} value={reference.dateTo} onChange={(value) => onUpdate(index, { dateTo: value })} /></div>
        {references.length > 1 && <button type="button" className="mytev-remove-reference remove-action" aria-label={`Remove ${referenceLabel}`} disabled={saving} onClick={() => onRemove(index)}>Remove</button>}
      </fieldset>;
    })}</div>
  </>;
}

function documentId() {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function hasRowData(row: TevItineraryRow) {
  return Boolean(row.dateFrom || row.dateTo || row.visitedPlaces || row.departureTimeFrom || row.departureTimeTo || row.still || row.stillWithPerDiem || row.region || row.claims.length || row.meansOfTransportation || row.transportation || row.otherTransportation);
}

function timestampMillis(value: unknown) {
  if (value && typeof value === "object" && "toMillis" in value && typeof value.toMillis === "function") return value.toMillis();
  return value instanceof Date ? value.getTime() : 0;
}

function initialItinerary() {
  return blankTevItinerary(documentId());
}

function MyTevForm({ profile, profileDivision, ownerId, initialRecord, personnel, rates, onCancel, onSaved }: { profile: TevProfile; profileDivision: TevDivision | null; ownerId: string; initialRecord?: MyTevRecord; personnel: TevPersonnel[]; rates: TevRegionRate[]; onCancel: () => void; onSaved: (record: MyTevRecord) => void }) {
  const [step, setStep] = useState<"details" | "itineraries">("details");
  const [month, setMonth] = useState(() => initialRecord?.month ?? localMonthValue());
  const [officialStation, setOfficialStation] = useState<TevOfficialStation>(() => initialRecord?.officialStation ?? tevOfficialStations[0]);
  const [references, setReferences] = useState<TevTravelReference[]>(() => initialRecord ? initialRecord.travelReferences.map((reference) => ({ ...reference, toDateRecordsUnit: reference.toDateRecordsUnit ?? "" })) : [blankTevTravelReference()]);
  const [selectedEvidence, setSelectedEvidence] = useState<string[]>(() => initialRecord
    ? tevEvidenceOptions.filter((option) => initialRecord.evidenceOfTravelOptions?.includes(option.label) || option.pattern.test(initialRecord.evidenceOfTravel ?? "")).map((option) => option.label)
    : []);
  const [additionalEvidence, setAdditionalEvidence] = useState(() => initialRecord?.evidenceOfTravelAdditional || additionalTevEvidenceFromLegacyValue(initialRecord?.evidenceOfTravel ?? ""));
  const [certification, setCertification] = useState<TevCertificationOfTravel>(() => ({ ...defaultTevCertificationOfTravel(), ...initialRecord?.certificationOfTravel }));
  const evidenceOfTravel = selectedEvidence.join(", ");
  const [divisionName, setDivisionName] = useState<TevDivision>(() => initialRecord?.divisionName ?? profileDivision ?? tevDivisions[0]);
  const [itineraries, setItineraries] = useState<TevItinerary[]>(() => initialRecord
    ? initialRecord.itineraries.map((itinerary) => ({ ...itinerary, rows: itinerary.rows.map((row) => ({ ...row, still: Boolean(row.still) && !row.stillWithPerDiem, stillWithPerDiem: Boolean(row.stillWithPerDiem), meansOfTransportation: normalizeTevTransportationMeansForEditor(row.meansOfTransportation), orTicket: Boolean(row.orTicket), otherTransportation: row.otherTransportation ?? "", claims: [...row.claims] })) }))
    : [initialItinerary()]);
  const [selectedPersonnelEntries, setSelectedPersonnelEntries] = useState<TevPersonnelDraft[]>([]);
  const [removedPersonnelIds, setRemovedPersonnelIds] = useState<string[]>([]);
  const [personnelRemovalTarget, setPersonnelRemovalTarget] = useState<{ userId: string; name: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState("");

  useEffect(() => {
    if (!initialRecord && profileDivision) setDivisionName(profileDivision);
  }, [initialRecord, profileDivision]);

  function updateReference(index: number, changes: Partial<TevTravelReference>) {
    setReferences((current) => current.map((reference, itemIndex) => itemIndex === index ? { ...reference, ...changes } : reference));
    setMessage("");
  }

  function updateCertification(changes: Partial<TevCertificationOfTravel>) {
    setCertification((current) => ({ ...current, ...changes }));
  }

  function updateMonth(value: string) {
    setMonth(value);
    setMessage("");
  }

  function updateSelectedPersonnel(index: number, userId: string) {
    setSelectedPersonnelEntries((current) => current.map((entry, itemIndex) => itemIndex === index ? {
      ...entry,
      userId,
      ...(entry.userId !== userId ? { travelReferences: [blankTevTravelReference()] } : {}),
    } : entry));
    setMessage("");
  }

  function addPersonnelSlot() {
    const retainedPersonnelCount = (initialRecord?.sharedWith ?? []).filter((userId) => !removedPersonnelIds.includes(userId)).length;
    const availableSlots = maxTevPersonnel - retainedPersonnelCount;
    setSelectedPersonnelEntries((current) => current.length >= availableSlots ? current : [...current, { key: documentId(), userId: "", travelReferences: [blankTevTravelReference()] }]);
  }

  function removePersonnelSlot(index: number) {
    setSelectedPersonnelEntries((current) => current.filter((_, itemIndex) => itemIndex !== index));
  }

  function updatePersonnelReference(personnelIndex: number, referenceIndex: number, changes: Partial<TevTravelReference>) {
    setSelectedPersonnelEntries((current) => current.map((entry, entryIndex) => entryIndex !== personnelIndex ? entry : {
      ...entry,
      travelReferences: entry.travelReferences.map((reference, itemIndex) => itemIndex === referenceIndex ? { ...reference, ...changes } : reference),
    }));
    setMessage("");
  }

  function addPersonnelReference(personnelIndex: number) {
    setSelectedPersonnelEntries((current) => current.map((entry, entryIndex) => entryIndex !== personnelIndex || entry.travelReferences.length >= maxTravelReferences ? entry : {
      ...entry,
      travelReferences: [...entry.travelReferences, blankTevTravelReference()],
    }));
  }

  function removePersonnelReference(personnelIndex: number, referenceIndex: number) {
    setSelectedPersonnelEntries((current) => current.map((entry, entryIndex) => entryIndex !== personnelIndex ? entry : {
      ...entry,
      travelReferences: entry.travelReferences.filter((_, itemIndex) => itemIndex !== referenceIndex),
    }));
  }

  function updateItinerary(itineraryId: string, changes: Partial<Pick<TevItinerary, "dateFrom" | "dateTo">>) {
    setItineraries((current) => current.map((itinerary) => itinerary.id === itineraryId ? { ...itinerary, ...changes } : itinerary));
  }

  function updateRow(itineraryId: string, rowIndex: number, changes: Partial<TevItineraryRow>) {
    setItineraries((current) => current.map((itinerary) => itinerary.id !== itineraryId ? itinerary : {
      ...itinerary,
      rows: itinerary.rows.map((row, itemIndex) => itemIndex === rowIndex ? { ...row, ...changes } : row),
    }));
  }

  function removeRow(itineraryId: string, rowIndex: number) {
    setItineraries((current) => current.map((itinerary) => itinerary.id !== itineraryId ? itinerary : {
      ...itinerary,
      rows: itinerary.rows.filter((_, itemIndex) => itemIndex !== rowIndex),
    }));
  }

  function toggleClaim(itineraryId: string, rowIndex: number, claimId: TevItineraryRow["claims"][number], checked: boolean) {
    const itinerary = itineraries.find((item) => item.id === itineraryId);
    const row = itinerary?.rows[rowIndex];
    if (!row) return;
    const claims = checked ? [...new Set([...row.claims, claimId])] : row.claims.filter((item) => item !== claimId);
    updateRow(itineraryId, rowIndex, { claims });
  }

  function toggleEvidence(option: string, checked: boolean) {
    setSelectedEvidence((current) => checked
      ? tevEvidenceOptions.filter((item) => current.includes(item.label) || item.label === option).map((item) => item.label)
      : current.filter((item) => item !== option));
    setMessage("");
  }

  function continueToItineraries(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setMessage("");
    if (!profile.name || !profile.address || !profile.taxIdentificationNo || !profile.position) {
      setMessage("Complete your name, address, Tax Identification No., and position in Profile first.");
      return;
    }
    if (!monthDateBounds(month)) {
      setMessage("Choose a valid Month and Year.");
      return;
    }
    if (references.some((reference) => reference.dateFrom && reference.dateTo && reference.dateTo < reference.dateFrom)) {
      setMessage("Each Travel Order end date must be on or after its start date.");
      return;
    }
    const selectedEntries = selectedPersonnelEntries.filter((entry) => entry.userId);
    if (selectedEntries.some((entry) => entry.travelReferences.some((reference) => reference.dateFrom && reference.dateTo && reference.dateTo < reference.dateFrom))) {
      setMessage("Each selected personnel's Travel Order end date must be on or after its start date.");
      return;
    }
    if (!selectedEvidence.length) {
      setMessage("Select at least one evidence of travel.");
      return;
    }
    setStep("itineraries");
  }

  function normalizedItineraries() {
    const saved: TevItinerary[] = [];
    for (const [itineraryIndex, itinerary] of itineraries.entries()) {
      const rows = itinerary.rows.filter(hasRowData).map((row) => ({
        ...row,
        still: Boolean(row.still && !row.stillWithPerDiem),
        stillWithPerDiem: Boolean(row.stillWithPerDiem),
        dateTo: row.dateTo && row.dateTo >= row.dateFrom ? row.dateTo : row.dateFrom,
        visitedPlaces: row.visitedPlaces.trim(),
        departureTimeFrom: row.departureTimeFrom,
        departureTimeTo: row.departureTimeTo,
        region: row.still && !row.stillWithPerDiem ? "" : row.region,
        claims: row.still && !row.stillWithPerDiem ? [] : row.claims,
        meansOfTransportation: isTevStillRow(row) ? "" : row.meansOfTransportation,
        transportation: isTevStillRow(row) ? "" : row.meansOfTransportation === "Not Applicable" ? "Not Applicable" : row.transportation.trim(),
        otherTransportation: !isTevStillRow(row) && row.meansOfTransportation === "Others" ? row.otherTransportation?.trim() ?? "" : "",
      }));
      if (!rows.length) return { error: `Add at least one travel line to Itinerary ${itineraryIndex + 1}.` };
      for (const [rowIndex, row] of rows.entries()) {
        const stillRow = isTevStillRow(row);
        if (!row.dateFrom || !row.dateTo || !row.visitedPlaces || (!stillRow && (!row.departureTimeFrom || !row.departureTimeTo))) {
          const missingFields = stillRow ? "date and destination" : "date, destination, and times";
          return { error: `Complete the ${missingFields} for Itinerary ${itineraryIndex + 1}, row ${rowIndex + 1}.` };
        }
        if ((!stillRow || row.stillWithPerDiem) && !rates.some((rate) => rate.region === row.region)) {
          return { error: `Select a valid region for Itinerary ${itineraryIndex + 1}, row ${rowIndex + 1}.` };
        }
        if (!stillRow && !row.meansOfTransportation) {
          return { error: `Select the means of transportation for Itinerary ${itineraryIndex + 1}, row ${rowIndex + 1}.` };
        }
        if (!stillRow && isTevTransportationAmountRequired(row.meansOfTransportation) && !row.transportation) {
          return { error: `Enter the transportation amount for Itinerary ${itineraryIndex + 1}, row ${rowIndex + 1}.` };
        }
        if (!stillRow && row.meansOfTransportation === "Others" && !row.otherTransportation) {
          return { error: `Describe the other means of transportation for Itinerary ${itineraryIndex + 1}, row ${rowIndex + 1}.` };
        }
      }
      const dateValues = rows.flatMap((row) => [row.dateFrom, row.dateTo]).sort();
      saved.push({ ...itinerary, dateFrom: dateValues[0], dateTo: dateValues[dateValues.length - 1], rows });
    }
    return { itineraries: saved };
  }

  async function saveRecord(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setMessage("");
    if (!db) { setMessage("myTEV storage is unavailable."); return; }
    const firestore = db;
    const selectedPersonnel = selectedPersonnelEntries.filter((entry) => entry.userId).map((entry) => ({
      ...entry,
      person: personnel.find((candidate) => candidate.userId === entry.userId),
    }));
    if (selectedPersonnel.some((entry) => !entry.person)) {
      setMessage("A selected person is no longer available. Refresh and select them again.");
      return;
    }
    if (selectedPersonnel.some((entry) => !entry.person?.profileComplete)) {
      setMessage("Each selected person must complete their name, address, Tax Identification No., and position in Profile first.");
      return;
    }
    const selectedUserIds = selectedPersonnel.map((entry) => entry.person!.userId);
    if (new Set(selectedUserIds).size !== selectedUserIds.length || selectedUserIds.some((userId) => initialRecord?.sharedWith?.includes(userId))) {
      setMessage("Each personnel can receive only one record for this TEV.");
      return;
    }
    const retainedPersonnelIds = (initialRecord?.sharedWith ?? []).filter((userId) => !removedPersonnelIds.includes(userId));
    if (selectedUserIds.length + retainedPersonnelIds.length > maxTevPersonnel) {
      setMessage(`A TEV can include up to ${maxTevPersonnel} personnel records.`);
      return;
    }
    if (selectedPersonnel.some((entry) => entry.travelReferences.some((reference) => reference.dateFrom && reference.dateTo && reference.dateTo < reference.dateFrom))) {
      setMessage("Each selected personnel's Travel Order end date must be on or after its start date.");
      return;
    }
    const result = normalizedItineraries();
    if (result.error || !result.itineraries?.length) { setMessage(result.error ?? "Add at least one itinerary."); return; }
    const totalAmount = totalsForRecord(result.itineraries, rates).grandTotal;
    const recordData = {
      ownerId,
      profile,
      month,
      officialStation,
      travelReferences: references.map((reference) => ({ ...reference, travelOrderNo: reference.travelOrderNo.trim() })),
      evidenceOfTravel: evidenceOfTravel.trim(),
      evidenceOfTravelOptions: tevEvidenceOptions.filter((option) => selectedEvidence.includes(option.label)).map((option) => option.label),
      evidenceOfTravelAdditional: additionalEvidence.trim(),
      certificationOfTravel: certification,
      divisionName,
      itineraries: result.itineraries,
      ...(initialRecord?.createdById && initialRecord.sourceRecordId ? { createdById: initialRecord.createdById, sourceRecordId: initialRecord.sourceRecordId } : {}),
    };
    setSaving(true);
    try {
      const reference = initialRecord
        ? doc(firestore, "myTevRecords", initialRecord.id)
        : doc(collection(firestore, "myTevRecords"));
      const sharedWith = [...new Set([...retainedPersonnelIds, ...selectedUserIds])];
      const hasExistingSharedWith = Array.isArray(initialRecord?.sharedWith);
      const sharedRecordData = { ...recordData, ...(hasExistingSharedWith || sharedWith.length ? { sharedWith } : {}) };
      const batch = writeBatch(firestore);
      if (initialRecord) batch.update(reference, sharedRecordData);
      else batch.set(reference, { ...sharedRecordData, createdAt: serverTimestamp() });

      const removedIds = removedPersonnelIds.filter((userId) => initialRecord?.sharedWith?.includes(userId));
      if (initialRecord && removedIds.length) {
        const removedIdSet = new Set(removedIds);
        const [createdRecordsSnapshot, notificationsSnapshot] = await Promise.all([
          getDocs(query(collection(firestore, "myTevRecords"), where("createdById", "==", ownerId))),
          getDocs(query(collection(firestore, "documentNotifications"), where("ownerId", "==", ownerId), where("documentId", "==", reference.id))),
        ]);
        createdRecordsSnapshot.docs.forEach((createdRecord) => {
          const createdRecordData = createdRecord.data();
          if (createdRecordData.sourceRecordId === reference.id && removedIdSet.has(createdRecordData.ownerId)) batch.delete(createdRecord.ref);
        });
        notificationsSnapshot.docs.forEach((notification) => {
          const notificationData = notification.data();
          if (notificationData.documentType === "Travel Expense Voucher" && removedIdSet.has(notificationData.recipientId)) batch.delete(notification.ref);
        });
      }
      selectedPersonnel.forEach((entry) => {
        const person = entry.person!;
        const personnelRecord = doc(collection(firestore, "myTevRecords"));
        batch.set(personnelRecord, {
          ...recordData,
          ownerId: person.userId,
          profile: person.recordProfile,
          travelReferences: entry.travelReferences.map((travelReference) => ({ ...travelReference, travelOrderNo: travelReference.travelOrderNo.trim() })),
          createdById: ownerId,
          sourceRecordId: reference.id,
          createdAt: serverTimestamp(),
        });
        const notification = makeDocumentNotification(firestore, {
          recipientId: person.userId,
          ownerId,
          documentId: reference.id,
          documentType: "Travel Expense Voucher",
          travelMonth: month,
          totalAmount,
        });
        batch.set(notification.reference, notification.data);
      });
      await batch.commit();
      onSaved({
        ...initialRecord,
        ...sharedRecordData,
        id: reference.id,
        ...(initialRecord ? {} : { createdAt: undefined }),
      });
    } catch (cause) {
      const code = (cause as { code?: string }).code;
      setMessage(code ? `Could not save myTEV (${code}).` : "Could not save myTEV. Try again.");
    } finally {
      setSaving(false);
    }
  }

  const recordTotals = totalsForRecord(itineraries, rates);
  const previouslyAddedPersonnel = (initialRecord?.sharedWith ?? []).filter((userId) => !removedPersonnelIds.includes(userId)).map((userId) => ({
    userId,
    name: personnel.find((person) => person.userId === userId)?.profile.name || "Previously added personnel",
  }));
  const retainedPersonnelCount = previouslyAddedPersonnel.length;

  return <section className="content-section mytev-form-section">
    <div className="section-heading"><div><p className="eyebrow">{initialRecord ? "Edit record · myTEV" : "New record · myTEV"}</p><h2>{initialRecord ? "Edit Travel Expense Voucher" : "Create Travel Expense Voucher"}</h2><p className="muted">Complete the trip details, then add itinerary lines. Long entries continue onto additional A4 pages automatically.</p></div><button type="button" className="ghost-button" onClick={onCancel}>Cancel</button></div>
    <ol className="mytev-stepper" aria-label="myTEV creation steps"><li className={step === "details" ? "is-current" : "is-complete"} aria-current={step === "details" ? "step" : undefined}><span>01</span>Trip details</li><li className={step === "itineraries" ? "is-current" : ""} aria-current={step === "itineraries" ? "step" : undefined}><span>02</span>Itineraries</li></ol>
    {message && <p className="mytev-form-message" role="alert">{message}</p>}
    {step === "details" ? <form className="mytev-form" onSubmit={continueToItineraries}>
      <section className="mytev-form-group"><h3>Official travel</h3><div className="mytev-trip-fields">
        <label>Official Station<select value={officialStation} onChange={(event) => setOfficialStation(event.target.value as TevOfficialStation)} required>{tevOfficialStations.map((station) => <option key={station} value={station}>{station}</option>)}</select></label>
        <label>Month and Year<input type="month" value={month} onChange={(event) => updateMonth(event.target.value)} required /></label>
        <label className="mytev-division-field">Division<select value={divisionName} disabled={Boolean(initialRecord) || profileDivision !== null} onChange={(event) => setDivisionName(event.target.value as TevDivision)} required>{tevDivisions.map((division) => <option key={division}>{division}</option>)}</select></label>
      </div></section>
      <section className="mytev-form-group mytev-personnel-group">
        <div className="mytev-form-group-heading"><div><h3>Personnel for this TEV</h3><p>Add regular and admin personnel from your Division. Each person receives a separate myTEV record with their own profile and Travel Order references.</p></div><button type="button" className="ghost-button" disabled={selectedPersonnelEntries.length >= maxTevPersonnel - retainedPersonnelCount} onClick={addPersonnelSlot}>+ Add another personnel</button></div>
        {previouslyAddedPersonnel.length > 0 && <div className="mytev-existing-personnel"><strong>Already included on this TEV</strong><ul>{previouslyAddedPersonnel.map((person) => <li key={person.userId}><span>{person.name}</span><button type="button" className="mytev-remove-personnel remove-action" aria-label={`Remove ${person.name} from this TEV`} disabled={saving} onClick={() => setPersonnelRemovalTarget(person)}>Remove</button></li>)}</ul><p>These personnel and their records stay attached unless you confirm removal and save this TEV.</p></div>}
        {selectedPersonnelEntries.length > 0 && <div className="mytev-personnel-list">{selectedPersonnelEntries.map((entry, index) => {
          const selectedPerson = personnel.find((person) => person.userId === entry.userId);
          return <div className="mytev-personnel-entry" key={entry.key}>
          <div className="name-search-field"><span>Add a Personnel for this TEV</span><NameSearchSelect aria-label={`Personnel for this TEV ${index + 1}`} value={entry.userId} onChange={(userId) => updateSelectedPersonnel(index, userId)} disabled={saving}>
            <option value="">Select a personnel</option>
            {personnel.filter((person) => person.userId === entry.userId || (!initialRecord?.sharedWith?.includes(person.userId) && !selectedPersonnelEntries.some((selectedEntry, selectedIndex) => selectedIndex !== index && selectedEntry.userId === person.userId))).map((person) => <option key={person.userId} value={person.userId} disabled={!person.profileComplete}>{person.profile.name}</option>)}
          </NameSearchSelect></div>
          <button type="button" className="mytev-remove-personnel remove-action" aria-label={`Remove personnel ${index + 1}`} disabled={saving} onClick={() => removePersonnelSlot(index)}>Remove</button>
          {entry.userId && <div className="mytev-personnel-references"><TravelReferenceEditor
            references={entry.travelReferences}
            month={month}
            title={`Travel Order references for ${selectedPerson?.profile.name ?? "this personnel"}`}
            description="Enter this person's travel order number and approved date range for each trip."
            labelPrefix={`${selectedPerson?.profile.name ?? `Personnel ${index + 1}`} Travel Order`}
            saving={saving}
            onAdd={() => addPersonnelReference(index)}
            onUpdate={(referenceIndex, changes) => updatePersonnelReference(index, referenceIndex, changes)}
            onRemove={(referenceIndex) => removePersonnelReference(index, referenceIndex)}
          /></div>}
        </div>;
        })}</div>}
        {personnel.length === 0 && <p className="mytev-personnel-empty">No other personnel accounts are available.</p>}
      </section>
      <section className="mytev-form-group"><TravelReferenceEditor
        references={references}
        month={month}
        title={`Travel Order references for ${profile.name || "this TEV"}`}
        description="Enter your travel order number and approved date range for each trip."
        labelPrefix={`${profile.name || "Your"} Travel Order`}
        saving={saving}
        onAdd={() => setReferences((current) => current.length >= maxTravelReferences ? current : [...current, blankTevTravelReference()])}
        onUpdate={updateReference}
        onRemove={(index) => setReferences((current) => current.filter((_, itemIndex) => itemIndex !== index))}
      />
        <fieldset className="mytev-certification-picker"><legend>Certification of Travel Completed</legend><div className="mytev-certification-options">
          <label><input type="checkbox" checked={certification.strictlyInAccordance} onChange={(event) => updateCertification({ strictlyInAccordance: event.target.checked })} disabled={saving} /><span>Strictly in accordance with the approved itinerary.</span></label>
          <label><input type="checkbox" checked={certification.cutShort} onChange={(event) => updateCertification({ cutShort: event.target.checked })} disabled={saving} /><span>Cut short as explained below.</span></label>
          <label><input type="checkbox" checked={certification.extended} onChange={(event) => updateCertification({ extended: event.target.checked })} disabled={saving} /><span>Extended as explained below, additional itinerary was submitted.</span></label>
          <label><input type="checkbox" checked={certification.otherDeviation} onChange={(event) => updateCertification({ otherDeviation: event.target.checked })} disabled={saving} /><span>Other deviation as explained below.</span></label>
        </div>
        {certification.cutShort && <div className="mytev-certification-fields">
          <label>Amount<input type="number" min="0" step="0.01" inputMode="decimal" value={certification.cutShortAmount} onChange={(event) => updateCertification({ cutShortAmount: event.target.value })} placeholder="0.00" /></label>
          <label>OR No.<input value={certification.cutShortOrNo} maxLength={60} onChange={(event) => updateCertification({ cutShortOrNo: event.target.value })} /></label>
          <div className="mytev-date-field"><span>Date</span><MonthAwareDateInput label="Cut short refund date" month={month} value={certification.cutShortDate} onChange={(value) => updateCertification({ cutShortDate: value })} /></div>
        </div>}
        {(certification.cutShort || certification.extended || certification.otherDeviation) && <label className="mytev-certification-explanation">Explanation or Justification<textarea value={certification.otherExplanation} maxLength={500} rows={3} required onChange={(event) => updateCertification({ otherExplanation: event.target.value })} /></label>}
        </fieldset>
        <fieldset className="mytev-evidence-picker"><legend>Evidence of Travel</legend><div className="mytev-evidence-options">{tevEvidenceOptions.map((option) => <label key={option.label}><input type="checkbox" checked={selectedEvidence.includes(option.label)} onChange={(event) => toggleEvidence(option.label, event.target.checked)} disabled={saving} /><span>{option.label}</span></label>)}</div><label className="mytev-evidence-additional">Additional Evidence of Travel<textarea value={additionalEvidence} maxLength={500} rows={2} placeholder="Enter any additional evidence of travel" onChange={(event) => setAdditionalEvidence(event.target.value)} disabled={saving} /></label></fieldset>
      </section>
      <div className="mytev-form-actions"><button type="button" className="ghost-button" onClick={onCancel}>Cancel</button><button className="primary-button">Continue</button></div>
    </form> : <form className="mytev-form mytev-itinerary-form" onSubmit={saveRecord}>
      {itineraries.map((itinerary, itineraryIndex) => {
        const rowLimitReached = itinerary.rows.length >= maxItineraryRows;
        const rowThirteenFilled = Boolean(itinerary.rows[maxItineraryRows - 1] && hasRowData(itinerary.rows[maxItineraryRows - 1]));
        return <section className="mytev-itinerary-editor" key={itinerary.id}>
          <div className="mytev-itinerary-editor-heading"><div><p className="eyebrow">Itinerary {String(itineraryIndex + 1).padStart(2, "0")}</p><h3>Itinerary of Travel</h3><p className="muted">Add travel lines as needed. Dense entries continue onto additional A4 pages automatically.</p></div>{itineraries.length > 1 && <button type="button" className="mytev-remove-itinerary remove-action" onClick={() => setItineraries((current) => current.filter((item) => item.id !== itinerary.id))}>Remove itinerary</button>}</div>
          <div className="mytev-itinerary-rows" role="group" aria-label={`Itinerary ${itineraryIndex + 1} fixed rows`}>
            {itinerary.rows.map((row, rowIndex) => <fieldset className="mytev-itinerary-line" key={`${itinerary.id}-row-${rowIndex}`}>
              <legend>Row {String(rowIndex + 1).padStart(2, "0")}</legend>
              <div className="mytev-itinerary-line-actions"><button type="button" className="mytev-remove-row remove-action" aria-label={`Remove itinerary ${itineraryIndex + 1}, row ${rowIndex + 1}`} onClick={() => removeRow(itinerary.id, rowIndex)}>Remove row</button></div>
              <div className="mytev-itinerary-row-top">
                <div className="mytev-date-field"><span>Date</span><MonthAwareDateInput label="Itinerary date" month={month} value={row.dateFrom} onChange={(value) => {
                  updateRow(itinerary.id, rowIndex, { dateFrom: value, dateTo: value });
                }} /></div>
                <label className="mytev-row-places">Visited Places<input value={row.visitedPlaces} maxLength={180} onChange={(event) => updateRow(itinerary.id, rowIndex, { visitedPlaces: event.target.value })} /></label>
                <label>Departure Time From<input type="time" value={row.departureTimeFrom} onChange={(event) => updateRow(itinerary.id, rowIndex, { departureTimeFrom: event.target.value })} /></label>
                <label>Departure Time To<input type="time" value={row.departureTimeTo} onChange={(event) => updateRow(itinerary.id, rowIndex, { departureTimeTo: event.target.value })} /></label>
                <div className="mytev-row-still-options">
                  <label className="mytev-row-still"><input type="checkbox" checked={Boolean(row.still)} onChange={(event) => updateRow(itinerary.id, rowIndex, event.target.checked ? { still: true, stillWithPerDiem: false, region: "", claims: [], meansOfTransportation: "", transportation: "", orTicket: false, otherTransportation: "" } : { still: false, stillWithPerDiem: false, region: "", claims: [] })} /><span>Still</span></label>
                  <label className="mytev-row-still"><input type="checkbox" checked={Boolean(row.stillWithPerDiem)} onChange={(event) => updateRow(itinerary.id, rowIndex, event.target.checked ? { still: false, stillWithPerDiem: true, meansOfTransportation: "", transportation: "", orTicket: false, otherTransportation: "" } : { stillWithPerDiem: false })} /><span>Still with Per Diem</span></label>
                </div>
              </div>
              {(!isTevStillRow(row) || row.stillWithPerDiem) && <div className={`mytev-itinerary-row-bottom${row.stillWithPerDiem ? " mytev-itinerary-row-bottom--still-per-diem" : ""}`}>
                <label className="mytev-row-region">Region<select required={hasRowData(row)} value={row.region} onChange={(event) => updateRow(itinerary.id, rowIndex, { region: event.target.value })}><option value="">Select region</option>{rates.map((rate) => <option key={rate.region} value={rate.region}>{rate.region}</option>)}</select></label>
                {!isTevStillRow(row) && <>{row.meansOfTransportation === "Others" ? <div className="mytev-row-means mytev-row-means--other"><label htmlFor={`tev-other-means-${itinerary.id}-${rowIndex}`}>Means of Transportation</label><div className="mytev-other-means-control"><input id={`tev-other-means-${itinerary.id}-${rowIndex}`} type="text" maxLength={120} required={hasRowData(row)} value={row.otherTransportation ?? ""} onChange={(event) => updateRow(itinerary.id, rowIndex, { otherTransportation: event.target.value })} placeholder="Specify means of transportation" /><button type="button" onClick={() => updateRow(itinerary.id, rowIndex, { meansOfTransportation: "", otherTransportation: "" })}>Change mode</button></div></div> : <label className="mytev-row-means">Means of Transportation<select required={hasRowData(row)} value={row.meansOfTransportation} onChange={(event) => {
                  const means = event.target.value as TevItineraryRow["meansOfTransportation"];
                  const keepAmount = isTevTransportationAmountRequired(row.meansOfTransportation) && isTevTransportationAmountRequired(means);
                  updateRow(itinerary.id, rowIndex, { meansOfTransportation: means, transportation: means === "Not Applicable" ? "Not Applicable" : keepAmount ? row.transportation : "", orTicket: isTevCenrrTransportationMeans(means) && row.orTicket ? true : false, otherTransportation: "" });
                }}><option value="">Select mode</option>{tevTransportationMeans.map((means) => <option key={means} value={means}>{means}</option>)}</select></label>}
                <label className="mytev-row-transportation">Transportation{isTevTransportationAmountRequired(row.meansOfTransportation) ? <input type="number" min="0" step="0.01" inputMode="decimal" value={row.transportation} onChange={(event) => updateRow(itinerary.id, rowIndex, { transportation: event.target.value })} placeholder="0.00" /> : <span className="mytev-not-applicable">{row.meansOfTransportation === "Not Applicable" ? "Not Applicable" : "Not applicable"}</span>}</label>
                <label className="mytev-row-or-ticket"><input type="checkbox" checked={Boolean(row.orTicket)} disabled={!isTevCenrrTransportationMeans(row.meansOfTransportation)} onChange={(event) => updateRow(itinerary.id, rowIndex, { orTicket: event.target.checked })} /><span>OR/Ticket</span></label>
                </>}
              </div>}
              {(!isTevStillRow(row) || row.stillWithPerDiem) && <div className="mytev-itinerary-row-claims"><fieldset className="mytev-claim-picker"><legend>Claim / Per Diem</legend>{tevClaims.map((claim) => <label key={claim.id}><input type="checkbox" checked={row.claims.includes(claim.id)} disabled={!row.region} onChange={(event) => toggleClaim(itinerary.id, rowIndex, claim.id, event.target.checked)} /><span>{claim.label}{row.region && <small>₱{formatTevAmount(perDiemForClaims([claim.id], row.region, rates))}</small>}</span></label>)}</fieldset></div>}
            </fieldset>)}
          </div>
          <div className="mytev-add-row-control">{!rowThirteenFilled && <button type="button" className="ghost-button mytev-add-row" disabled={rowLimitReached} onClick={() => setItineraries((current) => current.map((item) => item.id === itinerary.id && item.rows.length < maxItineraryRows ? { ...item, rows: [...item.rows, blankTevItineraryRow()] } : item))}>Add row</button>}<span>{itinerary.rows.length} {itinerary.rows.length === 1 ? "row" : "rows"} · {rowLimitReached ? "maximum reached" : "page breaks are automatic"}</span></div>
        </section>;
      })}
      <button type="button" className="ghost-button mytev-add-itinerary" disabled={itineraries.length >= maxItineraries} onClick={() => setItineraries((current) => [...current, blankTevItinerary(documentId())])}>{itineraries.length >= maxItineraries ? "Maximum itineraries added" : "Add another itinerary"}</button>
      <div className="mytev-record-totals"><span>Per Diem Grand Total<strong>₱{formatTevAmount(recordTotals.perDiem)}</strong></span><span>Transportation Grand Total<strong>₱{formatTevAmount(recordTotals.transportation)}</strong></span><span>Itinerary Grand Total<strong>₱{formatTevAmount(recordTotals.grandTotal)}</strong></span></div>
      <div className="mytev-form-actions"><button type="button" className="ghost-button" onClick={() => { setMessage(""); setStep("details"); }}>Back to Trip Details</button><button type="button" className="ghost-button" onClick={onCancel}>Cancel</button><button className="primary-button" disabled={saving}>{saving ? "Saving..." : initialRecord ? "Save changes" : "Save"}</button></div>
    </form>}
    <DeleteConfirmation
      open={Boolean(personnelRemovalTarget)}
      title={`Remove ${personnelRemovalTarget?.name ?? "this personnel"} from this TEV?`}
      description="Their separate myTEV record and its notification will be deleted when you save your changes. This cannot be undone after saving."
      confirmLabel="Remove personnel"
      onCancel={() => setPersonnelRemovalTarget(null)}
      onConfirm={() => {
        if (personnelRemovalTarget) setRemovedPersonnelIds((current) => current.includes(personnelRemovalTarget.userId) ? current : [...current, personnelRemovalTarget.userId]);
        setMessage("");
        setPersonnelRemovalTarget(null);
      }}
    />
  </section>;
}

function MyTevList({ records, loading, deletingId, rates, rateError, onNew, onEdit, onView, onDelete }: { records: MyTevRecord[]; loading: boolean; deletingId: string | null; rates: TevRegionRate[] | null; rateError: string; onNew: () => void; onEdit: (record: MyTevRecord) => void; onView: (record: MyTevRecord) => void; onDelete: (record: MyTevRecord) => void }) {
  const { currentPage, pageCount, visibleRecords, setPage } = useRecordPagination(records);
  return <section className="content-section mytev-list-section">
    <div className="section-heading"><div><p className="eyebrow">myDocs · Travel expenses</p><h2>myTEV</h2><p className="muted">Create and retrieve travel expense forms as one coordinated A4 document set.</p></div><button type="button" className="primary-button" onClick={onNew}>Add</button></div>
    {loading ? <p className="muted mytev-loading">Loading myTEV records...</p> : records.length === 0 ? <div className="empty-state mytev-empty"><span className="empty-number">00</span><h3>No myTEV records yet</h3><p>Create a travel expense voucher and its itinerary pages.</p><button type="button" className="text-button plain-action document-create-action" onClick={onNew}>Create a myTEV record</button></div> : <div className="permit-table mytev-table">
      <RecordPagination totalRecords={records.length} currentPage={currentPage} pageCount={pageCount} onPageChange={setPage} label="myTEV record" />
      <div className="mytev-table-head"><span>Travel month</span><span>Total amount</span><span aria-hidden="true" /></div>
      {visibleRecords.map((record) => <div className="mytev-table-row" key={record.id}>
        <strong>{monthLabel(record.month)}</strong><strong>{rates ? `₱${formatTevAmount(totalsForRecord(record.itineraries, rates).grandTotal)}` : rateError ? "Rates unavailable" : "Loading rates..."}</strong>
        <span className="mytev-row-actions"><button type="button" className="row-action" onClick={() => onEdit(record)}>Edit</button><button type="button" className="row-action" onClick={() => onView(record)}>View</button><button type="button" className="delete-button" disabled={deletingId !== null} onClick={() => onDelete(record)}>{deletingId === record.id ? "Deleting..." : "Delete"}</button></span>
      </div>)}
    </div>}
  </section>;
}

type PdfTableBorderSide = "top" | "right" | "bottom" | "left";
type PdfTableBorder = { width: number; style: string; color: string };

function normalizePdfTableBorders(clonedDocument: Document, pageIndex: number) {
  const page = clonedDocument.querySelectorAll<HTMLElement>(".mytev-screen-document-pages .mytev-paper-frame").item(pageIndex);
  const clonedWindow = clonedDocument.defaultView;
  if (!page || !clonedWindow) return;

  page.querySelectorAll<HTMLTableElement>("table").forEach((table) => {
    const rows = Array.from(table.rows);
    const cells = rows.flatMap((row) => Array.from(row.cells));
    if (cells.length < 2) return;
    if (clonedWindow.getComputedStyle(table).borderCollapse !== "collapse") return;

    const borderByCell = new Map<HTMLTableCellElement, Record<PdfTableBorderSide, PdfTableBorder>>();
    cells.forEach((cell) => {
      const computed = clonedWindow.getComputedStyle(cell);
      borderByCell.set(cell, {
        top: { width: Number.parseFloat(computed.borderTopWidth) || 0, style: computed.borderTopStyle, color: computed.borderTopColor },
        right: { width: Number.parseFloat(computed.borderRightWidth) || 0, style: computed.borderRightStyle, color: computed.borderRightColor },
        bottom: { width: Number.parseFloat(computed.borderBottomWidth) || 0, style: computed.borderBottomStyle, color: computed.borderBottomColor },
        left: { width: Number.parseFloat(computed.borderLeftWidth) || 0, style: computed.borderLeftStyle, color: computed.borderLeftColor },
      });
    });

    const grid: Array<Array<HTMLTableCellElement | undefined>> = rows.map(() => []);
    rows.forEach((row, rowIndex) => {
      let column = 0;
      const groupEnd = (() => {
        let end = rowIndex;
        while (end + 1 < rows.length && rows[end + 1].parentElement === row.parentElement) end += 1;
        return end;
      })();
      Array.from(row.cells).forEach((cell) => {
        while (grid[rowIndex][column]) column += 1;
        const columnSpan = Math.max(1, cell.colSpan);
        const rowSpanAttribute = cell.getAttribute("rowspan");
        const rowSpan = rowSpanAttribute === "0" ? groupEnd - rowIndex + 1 : Math.max(1, cell.rowSpan);
        const bottom = Math.min(groupEnd, rowIndex + rowSpan - 1);
        const right = column + columnSpan - 1;
        for (let occupiedRow = rowIndex; occupiedRow <= bottom; occupiedRow += 1) {
          for (let occupiedColumn = column; occupiedColumn <= right; occupiedColumn += 1) grid[occupiedRow][occupiedColumn] = cell;
        }
        column = right + 1;
      });
    });

    const cellIds = new Map<HTMLTableCellElement, number>();
    cells.forEach((cell, index) => cellIds.set(cell, index));
    const handledEdges = new Set<string>();
    const setBorder = (cell: HTMLTableCellElement, side: PdfTableBorderSide, border: PdfTableBorder, width: number) => {
      cell.style.setProperty(`border-${side}-width`, `${width}px`, "important");
      cell.style.setProperty(`border-${side}-style`, border.style, "important");
      cell.style.setProperty(`border-${side}-color`, border.color, "important");
    };
    const normalizeSharedEdge = (first: HTMLTableCellElement, firstSide: PdfTableBorderSide, second: HTMLTableCellElement, secondSide: PdfTableBorderSide, axis: "horizontal" | "vertical") => {
      const firstId = cellIds.get(first);
      const secondId = cellIds.get(second);
      if (firstId === undefined || secondId === undefined) return;
      const edgeKey = `${axis}:${firstId}:${secondId}`;
      if (handledEdges.has(edgeKey)) return;
      handledEdges.add(edgeKey);

      const firstBorder = borderByCell.get(first)![firstSide];
      const secondBorder = borderByCell.get(second)![secondSide];
      if (firstBorder.style === "hidden" || secondBorder.style === "hidden") {
        setBorder(first, firstSide, { ...firstBorder, style: "none" }, 0);
        setBorder(second, secondSide, { ...secondBorder, style: "none" }, 0);
        return;
      }
      const candidates = [firstBorder, secondBorder].filter((border) => border.width > 0 && border.style !== "none");
      if (!candidates.length) return;
      const winner = candidates.reduce((current, border) => border.width > current.width ? border : current);
      const halfWidth = winner.width / 2;
      setBorder(first, firstSide, winner, halfWidth);
      setBorder(second, secondSide, winner, halfWidth);
    };

    const columnCount = Math.max(...grid.map((row) => row.length));
    for (let rowIndex = 0; rowIndex < grid.length; rowIndex += 1) {
      for (let column = 0; column < columnCount - 1; column += 1) {
        const leftCell = grid[rowIndex][column];
        const rightCell = grid[rowIndex][column + 1];
        if (leftCell && rightCell && leftCell !== rightCell) normalizeSharedEdge(leftCell, "right", rightCell, "left", "vertical");
      }
    }
    for (let rowIndex = 0; rowIndex < grid.length - 1; rowIndex += 1) {
      for (let column = 0; column < columnCount; column += 1) {
        const upperCell = grid[rowIndex][column];
        const lowerCell = grid[rowIndex + 1][column];
        if (upperCell && lowerCell && upperCell !== lowerCell) normalizeSharedEdge(upperCell, "bottom", lowerCell, "top", "horizontal");
      }
    }

    table.style.setProperty("border-collapse", "separate", "important");
    table.style.setProperty("border-spacing", "0", "important");
  });
}

export default function MyTevModule({ user, focusRecordId, onFocusHandled, onPreviewClose }: { user: User; focusRecordId?: string; onFocusHandled?: () => void; onPreviewClose?: () => void }) {
  const [records, setRecords] = useState<MyTevRecord[]>([]);
  const [profile, setProfile] = useState<TevProfile | null>(null);
  const [profileDivision, setProfileDivision] = useState<TevDivision | null>(null);
  const [personnel, setPersonnel] = useState<TevPersonnel[]>([]);
  const [view, setView] = useState<"list" | "new" | "edit">("list");
  const [editingRecord, setEditingRecord] = useState<MyTevRecord | null>(null);
  const [preview, setPreview] = useState<MyTevRecord | null>(null);
  const [pendingDelete, setPendingDelete] = useState<MyTevRecord | null>(null);
  const [loading, setLoading] = useState(true);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [loadError, setLoadError] = useState("");
  const [regionRates, setRegionRates] = useState<TevRegionRate[] | null>(null);
  const [regionRateError, setRegionRateError] = useState("");
  const pagesRef = useRef<HTMLDivElement>(null);
  const printPagesRef = useRef<HTMLDivElement>(null);
  const [downloading, setDownloading] = useState(false);
  const [printing, setPrinting] = useState(false);
  const [previewError, setPreviewError] = useState("");
  const handledFocusIdRef = useRef<string | null>(null);

  useEffect(() => {
    let active = true;
    loadTevRegionRates().then((rates) => {
      if (active) {
        setRegionRates(rates);
        setRegionRateError("");
      }
    }).catch(() => {
      if (active) setRegionRateError("Could not load regional per diem rates from tev_rate.csv. Refresh the page to try again.");
    });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    const pages = pagesRef.current;
    if (!preview || !pages) return;

    const updatePageScale = () => {
      const frame = pages.querySelector<HTMLElement>(".mytev-paper-frame");
      const paper = frame?.querySelector<HTMLElement>(".mytev-paper");
      if (!frame || !paper) return;
      const paperWidth = Number.parseFloat(window.getComputedStyle(paper).width);
      if (!Number.isFinite(paperWidth) || paperWidth <= 0) return;
      const viewportWidth = window.innerWidth;
      const targetViewportWidth = viewportWidth * (viewportWidth <= 480 ? 0.94 : 0.9);
      const targetWidth = Math.min(paperWidth, targetViewportWidth, pages.clientWidth);
      pages.style.setProperty("--mytev-page-scale", String(targetWidth / paperWidth));
      pages.querySelectorAll<HTMLElement>(".mytev-paper-frame").forEach((pageFrame) => {
        pageFrame.style.width = `${targetWidth}px`;
      });
    };

    updatePageScale();
    const observer = new ResizeObserver(updatePageScale);
    observer.observe(pages);
    window.addEventListener("resize", updatePageScale);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", updatePageScale);
      pages.style.removeProperty("--mytev-page-scale");
      pages.querySelectorAll<HTMLElement>(".mytev-paper-frame").forEach((pageFrame) => {
        pageFrame.style.removeProperty("width");
      });
    };
  }, [preview]);

  useEffect(() => {
    let active = true;
    setProfileDivision(null);
    const firestore = db;
    if (!firestore) {
      setLoadError("myTEV storage is unavailable.");
      setLoading(false);
      return () => { active = false; };
    }
    Promise.all([
      getDoc(doc(firestore, "users", user.uid)),
      getDocs(query(collection(firestore, "myTevRecords"), where("ownerId", "==", user.uid))),
      getDocs(collection(firestore, "users")),
    ]).then(([profileSnapshot, recordsSnapshot, accountsSnapshot]) => {
      if (!active) return;
      const data = profileSnapshot.exists() ? profileSnapshot.data() : {};
      const currentProfile = accountProfileSelection(data);
      const accountUnit = currentProfile.unit || currentProfile.division;
      const currentOffice = currentProfile.office;
      setProfileDivision(accountTevDivision(currentOffice, accountUnit, currentProfile.division));
      setProfile({
        name: typeof data.name === "string" && data.name.trim() ? data.name.trim() : user.displayName ?? "",
        address: typeof data.address === "string" ? data.address.trim() : "",
        taxIdentificationNo: typeof data.taxIdentificationNo === "string" ? formatTaxIdentificationNo(data.taxIdentificationNo) : "",
        position: typeof data.position === "string" ? data.position.trim() : "",
        unit: accountUnit,
      });
      const allDivisionPersonnel = accountsSnapshot.docs.flatMap((account) => {
        const accountData = account.data();
        if (account.id === user.uid || !isEligiblePersonnelAccount(accountData.accountRole, accountData.accountStatus, accountData.email)) return [];
        const adminAccount = isApprovedAdminAccount(accountData.accountRole, accountData.accountStatus, accountData.email);
        const personnelProfile = accountProfileSelection(accountData);
        const accountProfile: TevProfile = {
          name: typeof accountData.name === "string" ? accountData.name.trim() : "",
          address: typeof accountData.address === "string" ? accountData.address.trim() : "",
          taxIdentificationNo: typeof accountData.taxIdentificationNo === "string" ? formatTaxIdentificationNo(accountData.taxIdentificationNo) : "",
          position: typeof accountData.position === "string" ? accountData.position.trim() : "",
          unit: personnelProfile.unit || personnelProfile.division,
        };
        const recordProfile: TevProfile = {
          name: typeof accountData.name === "string" ? accountData.name : "",
          address: typeof accountData.address === "string" ? accountData.address : "",
          taxIdentificationNo: typeof accountData.taxIdentificationNo === "string" ? accountData.taxIdentificationNo : "",
          position: typeof accountData.position === "string" ? accountData.position : "",
          unit: accountProfile.unit,
        };
        const office = personnelProfile.office;
        if (!accountProfile.name || (!accountProfile.unit && !adminAccount)) return [];
        if (!currentProfile.division || personnelProfile.division !== currentProfile.division) return [];
        const profileComplete = Boolean(office && accountProfile.address && accountProfile.taxIdentificationNo && accountProfile.position);
        return [{ userId: account.id, profile: accountProfile, recordProfile, office, profileComplete, adminAccount }];
      }).sort((first, second) => first.office.localeCompare(second.office) || first.profile.name.localeCompare(second.profile.name));
      setPersonnel(allDivisionPersonnel);
      const loaded = recordsSnapshot.docs.map((item) => {
        const record = { id: item.id, ...item.data() } as MyTevRecord;
        return {
          ...record,
          profile: {
            ...record.profile,
            name: record.profile.name.trim(),
            address: record.profile.address.trim(),
            taxIdentificationNo: formatTaxIdentificationNo(record.profile.taxIdentificationNo),
            position: record.profile.position.trim(),
          },
        };
      });
      loaded.sort((first, second) => timestampMillis(second.createdAt) - timestampMillis(first.createdAt));
      setRecords(loaded);
    }).catch((cause) => {
      const code = (cause as { code?: string }).code;
      if (active) setLoadError(code ? `Could not load myTEV records (${code}).` : "Could not load myTEV records. Refresh and try again.");
    }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [user.uid, user.displayName]);

  useEffect(() => {
    if (!focusRecordId) { handledFocusIdRef.current = null; return; }
    if (handledFocusIdRef.current === focusRecordId || loading) return;
    const record = records.find((item) => item.id === focusRecordId || item.sourceRecordId === focusRecordId);
    if (!record) return;
    handledFocusIdRef.current = focusRecordId;
    setPreview(record);
    setPreviewError("");
    onFocusHandled?.();
  }, [focusRecordId, loading, onFocusHandled, records]);

  async function deleteRecord(record: MyTevRecord) {
    if (!db) return;
    setDeletingId(record.id);
    setLoadError("");
    try {
      await deleteDoc(doc(db, "myTevRecords", record.id));
      setRecords((current) => current.filter((item) => item.id !== record.id));
      setPreview((current) => current?.id === record.id ? null : current);
      setPendingDelete(null);
    } catch (cause) {
      const code = (cause as { code?: string }).code;
      setLoadError(code ? `Could not delete myTEV (${code}).` : "Could not delete myTEV.");
      setPendingDelete(null);
    } finally { setDeletingId(null); }
  }

  async function preparePages(container: HTMLDivElement | null = pagesRef.current) {
    if (!container) throw new Error("The myTEV pages are not ready.");
    await Promise.all(Array.from(container.querySelectorAll("img")).map(async (image) => {
      if (!image.complete) await new Promise<void>((resolve, reject) => {
        image.onload = () => resolve();
        image.onerror = () => reject(new Error("The DA Caraga logo could not be loaded."));
      });
      if (image.naturalWidth === 0) throw new Error("The DA Caraga logo could not be loaded.");
      if (image.decode) await image.decode();
    }));
    if (document.fonts?.ready) await document.fonts.ready;
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    return Array.from(container.querySelectorAll<HTMLElement>(".mytev-paper-frame"));
  }

  async function downloadPdf() {
    setDownloading(true);
    setPreviewError("");
    try {
      const { html2canvas, jsPDF } = await loadPdfTools();
      const pages = await preparePages();
      const pdf = new jsPDF({ orientation: "portrait", unit: "mm", format: "a4" });
      for (const [index, page] of pages.entries()) {
        const canvas = await html2canvas(page, { backgroundColor: "#fff", logging: false, scale: 3, useCORS: true, onclone: (clonedDocument) => normalizePdfTableBorders(clonedDocument, index) });
        if (index > 0) pdf.addPage("a4", "portrait");
        pdf.addImage(canvas.toDataURL("image/png"), "PNG", 0, 0, 210, 297);
      }
      pdf.save(`mytev-${preview?.month ?? "travel"}-${preview?.id ?? "record"}.pdf`);
    } catch (cause) {
      setPreviewError(cause instanceof Error ? cause.message : "Unable to create the myTEV PDF.");
    } finally {
      setDownloading(false);
    }
  }

  async function printPages() {
    setPrinting(true);
    setPreviewError("");
    try {
      await preparePages(printPagesRef.current);
      window.print();
    } catch (cause) {
      setPreviewError(cause instanceof Error ? cause.message : "Unable to prepare the myTEV pages for printing.");
    } finally { setPrinting(false); }
  }

  const profileComplete = Boolean(profile?.name && profile.address && profile.taxIdentificationNo && profile.position);
  const formProfile = view === "edit" ? editingRecord?.profile ?? null : profile;

  return <div className="mytev-module">
    {loadError && <p className="error-message mytev-error" role="alert">{loadError}</p>}
    {regionRateError && <p className="error-message mytev-error" role="alert">{regionRateError}</p>}
    {(view === "new" || view === "edit") && formProfile ? regionRates ? <MyTevForm key={editingRecord?.id ?? "new"} profile={formProfile} profileDivision={profileDivision} ownerId={user.uid} initialRecord={view === "edit" ? editingRecord ?? undefined : undefined} personnel={personnel} rates={regionRates} onCancel={() => { setEditingRecord(null); setView("list"); }} onSaved={(record) => { setRecords((current) => current.some((item) => item.id === record.id) ? current.map((item) => item.id === record.id ? record : item) : [record, ...current]); setEditingRecord(null); setView("list"); }} /> : <section className="content-section mytev-form-section"><p className="muted">{regionRateError || "Loading regional per diem rates..."}</p><button type="button" className="ghost-button" onClick={() => { setEditingRecord(null); setView("list"); }}>Back</button></section> : <>
      {!profileComplete && !loading && <div className="mytev-profile-warning" role="status"><strong>Complete your Profile before creating myTEV records.</strong><span>Address, Tax Identification No., position, and name are used to prepare these forms.</span></div>}
      <MyTevList records={records} loading={loading} deletingId={deletingId} rates={regionRates} rateError={regionRateError} onNew={() => { setLoadError(""); setEditingRecord(null); setView("new"); }} onEdit={(record) => { setLoadError(""); setEditingRecord(record); setView("edit"); }} onView={(record) => { if (!regionRates) { setRegionRateError(regionRateError || "Regional rates are still loading. Wait a moment, then open the record again."); return; } setPreview(record); setPreviewError(""); }} onDelete={setPendingDelete} />
    </>}
    <DeleteConfirmation open={Boolean(pendingDelete)} title="Delete this myTEV record?" description="This removes the record and its generated document set permanently." busy={Boolean(pendingDelete && deletingId === pendingDelete.id)} onCancel={() => setPendingDelete(null)} onConfirm={() => { if (pendingDelete) void deleteRecord(pendingDelete); }} />
      {preview && regionRates && <div className="preview-backdrop mytev-preview-backdrop"><div className="preview-toolbar"><span>myTEV preview · A4 document set</span><button type="button" className="ghost-button" onClick={() => { setPreview(null); setPreviewError(""); onPreviewClose?.(); }}>Close</button><button type="button" className="pdf-button" disabled={downloading} onClick={() => void downloadPdf()}>{downloading ? "Preparing PDF..." : "Download PDF"}</button><button type="button" className="pdf-button" disabled={printing} onClick={() => void printPages()}>{printing ? "Preparing print..." : "Print"}</button>{previewError && <small className="download-error" role="alert">{previewError}</small>}</div><div ref={pagesRef} className="mytev-document-pages mytev-screen-document-pages"><MyTevDocuments record={preview} rates={regionRates} /></div><div ref={printPagesRef} className="mytev-document-pages mytev-print-document-pages"><MyTevDocuments record={preview} rates={regionRates} order="print" /></div></div>}
  </div>;
}
