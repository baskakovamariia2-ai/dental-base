"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { prisma } from "@/lib/db";
import { requireUser } from "@/lib/auth";
import { int, oneOf, optInt, optStr, safeReturn, str } from "@/lib/forms";
import { addDays, parseISODate, parseInputDateTime, toISODate } from "@/lib/dates";
import { completeAppointment, resyncCompletedAppointment } from "@/lib/appointments";
import { clearRecallOnBooking } from "@/lib/recall";
import { telegramTick } from "@/lib/tg-schedule";
import { unconfirmedVisitsOn } from "@/lib/consumables";
import { trackedItems } from "@/lib/consumables";
import { isValidTooth } from "@/lib/teeth";
import { APPOINTMENT_STATUS, values } from "@/lib/labels";

function readAppointment(fd: FormData) {
  const tooth = optInt(fd, "toothNumber");
  return {
    price: optInt(fd, "price"),
    toothNumber: tooth !== null && isValidTooth(tooth) ? tooth : null,
    treatmentItemId: optStr(fd, "treatmentItemId", 50),
    startsAt: parseInputDateTime(str(fd, "startsAt")),
    durationMin: Math.min(600, Math.max(5, int(fd, "durationMin", 60))),
    procedure: str(fd, "procedure", 200),
    doctorId: optStr(fd, "doctorId", 50),
    status: oneOf(fd, "status", values(APPOINTMENT_STATUS), "SCHEDULED"),
    comment: optStr(fd, "comment", 2000),
  };
}

/** После завершения одного приёма — на экран «Подтвердите расходники» (если есть, о чём спрашивать) */
async function consumablesUrl(appointmentId: string, back: string) {
  const a = await prisma.appointment.findUnique({ where: { id: appointmentId } });
  if (!a?.visitId) return null;
  const v = await prisma.visit.findUnique({ where: { id: a.visitId } });
  if (!v || v.consumablesConfirmed) return null;
  if ((await trackedItems()).length === 0) return null;
  return `/visits/${v.id}/consumables?${new URLSearchParams({ back })}`;
}

export async function createAppointment(formData: FormData) {
  await requireUser();
  const patientId = str(formData, "patientId", 50);
  const data = readAppointment(formData);
  if (!patientId || !data.startsAt || !data.procedure) {
    redirect(`/schedule/new?error=1${patientId ? `&patient=${patientId}` : ""}`);
  }
  if (data.treatmentItemId) {
    const it = await prisma.treatmentItem.findUnique({ where: { id: data.treatmentItemId } });
    if (!it || it.patientId !== patientId) data.treatmentItemId = null;
  }
  await prisma.appointment.create({ data: { ...data, startsAt: data.startsAt, patientId } });
  await clearRecallOnBooking(patientId, data.startsAt);
  void telegramTick().catch(() => {}); // сразу в Telegram-чат
  revalidatePath("/", "layout");
  redirect(`/schedule?view=day&date=${toISODate(data.startsAt)}`);
}

export async function updateAppointment(id: string, formData: FormData) {
  await requireUser();
  const data = readAppointment(formData);
  if (!data.startsAt || !data.procedure) redirect(`/schedule/${id}?error=1`);
  const current = await prisma.appointment.findUniqueOrThrow({ where: { id } });
  if (data.treatmentItemId) {
    const it = await prisma.treatmentItem.findUnique({ where: { id: data.treatmentItemId } });
    if (!it || it.patientId !== current.patientId) data.treatmentItemId = null;
  }
  const { status, ...rest } = data;
  await prisma.appointment.update({ where: { id }, data: { ...rest, startsAt: data.startsAt, ...(status !== "DONE" ? { status } : {}) } });
  const dayUrl = `/schedule?view=day&date=${toISODate(data.startsAt)}`;
  if (status === "DONE" && current.status === "DONE" && current.visitId) {
    // запись уже была завершена — обновляем историю, план и заработок
    await resyncCompletedAppointment(id);
  } else if (status === "DONE") {
    await completeAppointment(id);
    const url = await consumablesUrl(id, dayUrl);
    revalidatePath("/", "layout");
    if (url) redirect(url);
  }
  revalidatePath("/", "layout");
  redirect(dayUrl);
}

export async function setAppointmentStatus(id: string, formData: FormData) {
  await requireUser();
  const status = oneOf(formData, "status", values(APPOINTMENT_STATUS), "SCHEDULED");
  const back = safeReturn(formData, "");
  if (status === "DONE") {
    await completeAppointment(id);
    const a = await prisma.appointment.findUnique({ where: { id } });
    const url = await consumablesUrl(id, back || (a ? `/schedule?view=day&date=${toISODate(a.startsAt)}` : "/schedule"));
    revalidatePath("/", "layout");
    if (url) redirect(url);
  } else await prisma.appointment.update({ where: { id }, data: { status } });
  revalidatePath("/", "layout");
  if (back) redirect(back);
}

export async function toggleReminder(id: string, formData: FormData) {
  await requireUser();
  const a = await prisma.appointment.findUniqueOrThrow({ where: { id } });
  await prisma.appointment.update({ where: { id }, data: { reminderSent: !a.reminderSent } });
  revalidatePath("/", "layout");
  const back = safeReturn(formData, "");
  if (back) redirect(back);
}

export async function deleteAppointment(id: string) {
  await requireUser();
  const a = await prisma.appointment.delete({ where: { id } });
  revalidatePath("/", "layout");
  redirect(`/schedule?view=day&date=${toISODate(a.startsAt)}`);
}

/** Отчёт о смене: поправить процедуру, зуб и сумму (и у уже завершённой записи — историю, план, заработок) */
export async function updateFromReport(id: string, formData: FormData) {
  await requireUser();
  const current = await prisma.appointment.findUniqueOrThrow({ where: { id } });
  const back = safeReturn(formData, `/schedule/report?date=${toISODate(current.startsAt)}`);
  const procedure = str(formData, "procedure", 200);
  if (!procedure) redirect(back);
  const tooth = optInt(formData, "toothNumber");
  let treatmentItemId = optStr(formData, "treatmentItemId", 50);
  if (treatmentItemId) {
    const it = await prisma.treatmentItem.findUnique({ where: { id: treatmentItemId } });
    if (!it || it.patientId !== current.patientId) treatmentItemId = null;
  }
  await prisma.appointment.update({
    where: { id },
    data: { procedure, price: optInt(formData, "price"), toothNumber: tooth !== null && isValidTooth(tooth) ? tooth : null, treatmentItemId },
  });
  if (current.status === "DONE" && current.visitId) await resyncCompletedAppointment(id);
  revalidatePath("/", "layout");
  redirect(back);
}

/** Вызывается кнопкой «Напомнить в Telegram» */
export async function markReminderSent(id: string) {
  await requireUser();
  await prisma.appointment.update({ where: { id }, data: { reminderSent: true } });
  revalidatePath("/", "layout");
}

/** «Завершить день»: все записи дня → выполнены, процедуры → в план как выполненные, суммы → в заработок */
export async function completeDay(date: string) {
  await requireUser();
  const day = parseISODate(date);
  if (!day) return;
  const aps = await prisma.appointment.findMany({
    where: { startsAt: { gte: day, lt: addDays(day, 1) }, status: { notIn: ["CANCELLED", "NO_SHOW", "DONE"] } },
    orderBy: { startsAt: "asc" },
  });
  for (const a of aps) await completeAppointment(a.id);
  revalidatePath("/", "layout");
}

/** Завершить смену из отчёта: всё как «Завершить день», затем к расписанию этого дня */
export async function finishShift(date: string) {
  await completeDay(date);
  // сразу спросить, сколько ушло анестезий и оптрагейтов на каждого пациента
  const day = parseISODate(date);
  const askTracked = (await prisma.inventoryItem.count({ where: { trackPerVisit: true, archivedAt: null } })) > 0;
  if (day && askTracked && (await unconfirmedVisitsOn(day)).length > 0) redirect(`/schedule/report/consumables?date=${date}`);
  redirect(`/schedule?view=day&date=${date}`);
}
