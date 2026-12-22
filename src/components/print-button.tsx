"use client";

export function PrintButton({ backHref }: { backHref: string }) {
  return (
    <div className="no-print fixed inset-x-0 bottom-0 z-10 grid gap-1.5 bg-white/95 p-3 pb-[calc(env(safe-area-inset-bottom)+12px)] backdrop-blur">
      <div className="flex gap-2">
        <button type="button" onClick={() => window.print()} className="btn-primary flex-1">Сохранить PDF / Печать</button>
        <a href={backHref} className="btn-secondary">К пациенту</a>
      </div>
      <p className="text-center text-xs text-ink-soft">
        Если на iPhone окно не открылось, откройте план в Safari и выберите «Поделиться» → «Печать».
      </p>
    </div>
  );
}
