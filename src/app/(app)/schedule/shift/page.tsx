import Link from "next/link";
import { requireUser } from "@/lib/auth";
import { addDays, startOfDay, toISODate } from "@/lib/dates";
import { shiftDays } from "@/lib/shifts";
import { getSettings } from "@/lib/settings";
import { addShift } from "@/actions/shifts";
import { ErrorNote, PageHeader } from "@/components/ui";

/** «+ Смена» — забронированный день аренды кабинета */
export default async function NewShiftPage({ searchParams }: { searchParams: Promise<{ date?: string; error?: string }> }) {
  await requireUser();
  const { date, error } = await searchParams;
  const today = startOfDay(new Date());
  const [settings, shifts] = await Promise.all([getSettings(), shiftDays(today, addDays(today, 730))]);
  const upcoming = [...shifts.values()].sort((a, b) => a.date.localeCompare(b.date));
  return (
    <div>
      <PageHeader title="Новая смена" subtitle="День, когда кабинет забронирован" back="/schedule" />
      <ErrorNote show={!!error}>Выберите дату</ErrorNote>
      <form action={addShift} className="card card-pad space-y-4">
        <label className="block">
          <span className="label">Дата</span>
          <input type="date" name="date" required defaultValue={date ?? ""} min={toISODate(today)} className="input" />
        </label>
        <div className="flex gap-3">
          <label className="block flex-1"><span className="label">С</span><input type="time" name="start" defaultValue={settings.shiftStart} className="input" /></label>
          <label className="block flex-1"><span className="label">До</span><input type="time" name="end" defaultValue={settings.shiftEnd} className="input" /></label>
        </div>
        <button className="btn-primary w-full">Добавить смену</button>
        <p className="text-xs text-ink-mute">Смена подсветится в календаре и при записи пациента, а в Telegram-чат сразу уйдёт её сообщение.</p>
      </form>
      {upcoming.length > 0 && (
        <div className="mt-5">
          <div className="section-title">Уже есть смены</div>
          <div className="flex flex-wrap gap-2">
            {upcoming.map((s) => (
              <Link key={s.date} href={`/schedule?view=day&date=${s.date}`} className="rounded-full bg-emerald-50 px-3 py-1.5 text-sm font-medium text-emerald-800 ring-1 ring-emerald-200">
                {new Date(`${s.date}T12:00:00`).toLocaleDateString("ru-RU", { weekday: "short", day: "numeric", month: "short" })}
              </Link>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
