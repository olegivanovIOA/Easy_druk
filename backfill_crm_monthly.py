#!/usr/bin/env python3
"""
backfill_crm_monthly.py — Easy 3D Print Dashboard v1.0
Одноразовий (ручний) бекфіл data/crm_monthly_history.json — та сама логіка,
що й fetch_crm_deals.py (process_month), але прогнана по кожному місяцю
2026 року, а не тільки по поточному.

Обсяг/швидкість: на місяць — 3 воронки × (WON-запит з пагінацією + запит
причин відмов з пагінацією + запит списку стадій) = довше, ніж
backfill_batches_monthly.py. Для великих воронок (24 — тисячі угод/міс)
це може зайняти кілька хвилин на місяць. Тому для WON-угод сумарно за
місяць вистачає, а от прохід по ВСІХ угодах (для причин відмов) —
найважча частина.

Запуск:
  - вручну через GitHub Actions → workflow "Backfill CRM Monthly History" (workflow_dispatch)
  - або локально: BITRIX_WEBHOOK_URL=https://... python backfill_crm_monthly.py
"""

import json, os, time
from datetime import date, datetime, timedelta
from calendar import monthrange
from pathlib import Path

from fetch_crm_deals import month_bounds, process_month, WEBHOOK_URL

OUTPUT = Path(__file__).parent / "data" / "crm_monthly_history.json"
YEAR_START = date(2026, 1, 1)


def main():
    if not WEBHOOK_URL or WEBHOOK_URL == "/":
        raise ValueError("BITRIX_WEBHOOK_URL не встановлено")

    yesterday = date.today() - timedelta(days=1)
    if yesterday < YEAR_START:
        print("[Backfill CRM] Нема що бекфілити ще (рік щойно почався)")
        return

    history = {"months": []}
    if OUTPUT.exists():
        try:
            history = json.loads(OUTPUT.read_text(encoding="utf-8"))
        except Exception:
            history = {"months": []}
    months_out = {m["month"]: m for m in history.get("months", [])}

    # v4.6: інкрементально — повні місяці, які вже пораховані з актуальними
    # полями (cohort/bySource), НЕ перераховуємо (повний прогін = ~20 хв).
    # FORCE=1 (input workflow) — перерахувати все.
    # v4.9.1: воронки мають бути пораховані з історією переходів (method=history)
    def _pipes_ok(c):
        ps = c.get("pipelines") or []
        return bool(ps) and all(p.get("method") == "history" and p.get("v", 1) >= 2 for p in ps)
    force = os.environ.get("FORCE", "").strip() in ("1", "true", "yes")

    def save():
        # v7.8: запис після КОЖНОГО місяця — якщо job обірве тайм-аут, пораховане не пропаде
        history["months"] = sorted(months_out.values(), key=lambda m: m["month"])
        history["updated_at"] = datetime.utcnow().strftime("%Y-%m-%dT%H:%M:%SZ")
        OUTPUT.parent.mkdir(parents=True, exist_ok=True)
        OUTPUT.write_text(json.dumps(history, ensure_ascii=False, indent=2), encoding="utf-8")
    T0 = time.time()
    today = date.today()
    cur_year, cur_month = YEAR_START.year, YEAR_START.month
    while date(cur_year, cur_month, 1) <= today:
        month_start, month_end = month_bounds(cur_year, cur_month, cap_to=today)
        month_key = f"{cur_year:04d}-{cur_month:02d}"
        complete = month_end == date(cur_year, cur_month, monthrange(cur_year, cur_month)[1])
        prev = months_out.get(month_key)
        if not force and prev and prev.get("complete") and prev.get("cohort") and prev.get("bySource") is not None:
            _dl_old = prev.get("dealLists") is not None and any(
                lst and ("created" not in lst[0] or "g" not in lst[0]) for g in prev["dealLists"].values() for lst in g.values())
            if prev.get("dealLists") is None or _dl_old:   # v7.40: старі списки без дати створення — перезбираємо
                # v4.8: дешевий доповнювальний прохід — лише WON-угоди для списків ID (секунди, не хвилини)
                try:
                    from fetch_crm_deals import CATEGORIES, fetch_won_deals, build_deal_lists
                    by_cat = {str(c): {"group": g, "_deals": fetch_won_deals(c, month_start, month_end)}
                              for c, (_, g) in CATEGORIES.items()}
                    prev["dealLists"] = build_deal_lists(by_cat)
                    print(f"[Backfill CRM] ＋ {month_key}: додано списки ID угод")
                except Exception as e:
                    print(f"[Backfill CRM] ⚠ {month_key}: списки ID не додано: {e}")
            if prev.get("cohort") is not None and not _pipes_ok(prev["cohort"]):
                # v4.9: воронки по стадіях — дешевий доповнювальний прохід (~20 с/міс)
                try:
                    from fetch_crm_deals import compute_pipelines
                    prev["cohort"]["pipelines"] = compute_pipelines(month_start, month_end)
                    print(f"[Backfill CRM] ＋ {month_key}: додано воронки по стадіях")
                except Exception as e:
                    print(f"[Backfill CRM] ⚠ {month_key}: воронки не додано: {e}")
            if prev.get("cohort") is not None and (prev["cohort"].get("byCampaignDaily") is None
                                                   or prev["cohort"].get("campaignDailyV", 1) < 7):
                # v7.7: перерахунок з типом угоди (перша / повторна / «слон») — версія 2
                # v7.33: + кваліфіковані / в роботі + успішні по кампаніях — версія 3
                # v7.34: + ID угод «в роботі + успішні» (campaignDeals) — версія 4
                # v7.40: + дата закриття WON-угод (cl) — версія 6
                # v7.52: + сегмент B2B/B2C у рядках/угодах і воронка по сегментах (bySeg) — версія 7
                # v5.0: щоденна розбивка UTM-кампаній — дешевий доповнювальний прохід
                try:
                    from fetch_crm_deals import compute_campaign_daily
                    daily, cdeals, by_seg = compute_campaign_daily(month_start, month_end, with_deals=True)
                    prev["cohort"]["byCampaignDaily"], prev["cohort"]["campaignDeals"] = daily, cdeals
                    old_seg = prev["cohort"].get("bySeg") or {}
                    for g, v in by_seg.items():   # retention сегмента (якщо вже був з повного проходу) не чіпаємо
                        prev["cohort"].setdefault("bySeg", {})[g] = {**(old_seg.get(g) or {}), **v}
                    prev["cohort"]["campaignDailyV"] = 7
                    save()
                    print(f"[Backfill CRM] [{time.time() - T0:.0f} с] ＋ {month_key}: додано щоденну розбивку кампаній "
                          f"({len(prev['cohort']['byCampaignDaily'])} рядків)")
                except Exception as e:
                    print(f"[Backfill CRM] ⚠ {month_key}: щоденну розбивку не додано: {e}")
            if prev.get("dealLists") is not None and _pipes_ok(prev.get("cohort") or {}):
                print(f"[Backfill CRM] ⏭ {month_key}: вже пораховано (повний місяць) — пропускаю")
            cur_year, cur_month = (cur_year + 1, 1) if cur_month == 12 else (cur_year, cur_month + 1)
            continue
        t0 = time.time()
        print(f"[Backfill CRM] ══ Місяць {month_key}: {month_start} → {month_end} ══")
        try:
            result = process_month(month_start, month_end, month_key, complete)
            months_out[month_key] = result
            save()
            print(f"[Backfill CRM] ✓ {month_key}: ОПТ {result['wholesale']['deals']} угод, "
                  f"Роздріб {result['retail']['deals']} угод · {time.time() - t0:.0f} с")
        except Exception as e:
            print(f"[Backfill CRM] ✗ Помилка за {month_key}: {e}")

        if cur_month == 12:
            cur_year, cur_month = cur_year + 1, 1
        else:
            cur_month += 1

    history["months"] = sorted(months_out.values(), key=lambda m: m["month"])
    history["updated_at"] = datetime.utcnow().strftime("%Y-%m-%dT%H:%M:%SZ")

    OUTPUT.parent.mkdir(parents=True, exist_ok=True)
    OUTPUT.write_text(json.dumps(history, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"[Backfill CRM] ✓ Записано {OUTPUT}, всього місяців: {len(history['months'])}")


if __name__ == "__main__":
    main()
