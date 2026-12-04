#!/usr/bin/env python3
"""
fetch_crm_deals.py — Easy 3D Print Dashboard v1.0
Тягне УСПІШНІ (WON) угоди з Bitrix24 CRM за поточний місяць і рахує
виручку/середній чек/медіану по трьох продажних воронках, змаплених на
ОПТ/Роздріб.

Джерело: https://easy3dprint.bitrix24.eu (webhook, метод crm.deal.list).
Авторизація: BITRIX_WEBHOOK_URL — повний базовий URL вебхука
(https://портал.bitrix24.eu/rest/USER_ID/TOKEN/), окремий секрет,
не змішувати з CAPACITY_API_KEY (інша система).

Чому CLOSEDATE, а не MOVED_TIME: перевірено вручну на реальних WON-угодах
14.08.2026 — дата в CLOSEDATE щоразу збігається з датою в MOVED_TIME для
угод, що вже в стадії WON (Bitrix24 сам оновлює CLOSEDATE при переході в
успішну стадію). Для угод, що ще В РОБОТІ, CLOSEDATE — це плановий дедлайн,
не факт, тому фільтруємо СПОЧАТКУ по STAGE_ID=WON, і тільки тоді CLOSEDATE
з чистою совістю можна вважати датою фактичного закриття.

Воронки (crm.category.list, entityTypeId=2):
  24 "ОТДЕЛ ПРОДАЖ ПРОИЗВОДСТВО"  → ОПТ
  18 "ОТДЕЛ ПРОДАЖ ТОВАРКА"       → Роздріб
  32 "ОТДЕЛ ПРОДАЖ МАГАЗИН"       → Роздріб
  (мапінг підтверджено користувачем 14.08.2026; інші 6 воронок — внутрішні
  виробничі етапи, не продажні, не чіпаємо)

Обсяг: тільки в воронці 24 — 15 451 WON-угода за всю історію станом на
14.08.2026, тому тягнемо НЕ все, а тільки поточний місяць (filter по
CLOSEDATE), і накопичуємо через окремий backfill-скрипт для минулих
місяців (за аналогією з batches).
"""

import json, os, statistics, time
from datetime import date, datetime, timedelta
from calendar import monthrange
from pathlib import Path
import requests

WEBHOOK_URL = os.environ.get("BITRIX_WEBHOOK_URL", "").rstrip("/") + "/"
OUTPUT      = Path(__file__).parent / "data" / "crm_deals.json"

# category → (мітка, група ОПТ/Роздріб)
CATEGORIES = {
    24: ("ОТДЕЛ ПРОДАЖ ПРОИЗВОДСТВО", "wholesale"),
    18: ("ОТДЕЛ ПРОДАЖ ТОВАРКА", "retail"),
    32: ("ОТДЕЛ ПРОДАЖ МАГАЗИН", "retail"),
}

# Категорія 0 "ЛИДЫ" — дефолтна воронка Bitrix24 (первинний скринінг:
# спам/дублі/недодзвони, ДО того як звернення взагалі стає угодою в 24/18/32).
# Знайдено 24.08.2026: основний обсяг відмов (сотні на місяць — "Не берет/не
# отвечает", "СПАМ/МУСОР", "ДУБЛЬ" тощо) осідав саме тут і повністю випадав
# з дашборду, бо цю категорію ніколи не запитували.
# НЕ рахуємо сюди виручку/WON — незрозуміло, чи угода, що пройшла скринінг,
# рахується вдруге, коли потрапляє в 24/18/32 (ризик задвоєння), тому ця
# категорія йде ОКРЕМОЮ групою "screening": тільки причини відмов, без
# виручки/середнього чека/тірів.
SCREENING_CATEGORIES = {
    0: ("ЛИДЫ (первинний скринінг)", "screening"),
}

# Категорія 0 (дефолтна) використовує ГОЛІ коди стадій без префіксу "C{id}:"
# (напр. просто "WON"/"LOSE"/"16", а не "C24:WON") — і поле стадій у
# crm.status.list називається "DEAL_STAGE", без числового суфіксу.
# Усі інші (24/18/32 тощо) — "C{category}:{code}" і "DEAL_STAGE_{category}".
def _stage_entity_id(category_id):
    return "DEAL_STAGE" if category_id == 0 else f"DEAL_STAGE_{category_id}"


def _stage_filter_value(category_id, code):
    return code if category_id == 0 else f"C{category_id}:{code}"


PAGE_SIZE = 50  # фіксовано стороною Bitrix24, не параметризується


def month_bounds(year, month, cap_to=None):
    last_day = monthrange(year, month)[1]
    start = date(year, month, 1)
    end = date(year, month, last_day)
    if cap_to and end > cap_to:
        end = cap_to
    return start, end


def fetch_won_deals(category_id, date_from, date_to):
    """Усі WON-угоди воронки за період — з пагінацією (50/сторінку).
    DATE_CREATE додано 25.08.2026 для #7 (швидкість закриття) — рахуємо
    CLOSEDATE-DATE_CREATE ТІЛЬКИ для WON (де CLOSEDATE уже перевірено
    надійний), не для LOSE/скринінгу (там дата ще проблемна, див. 25.08.2026
    знахідку з totalReviewed)."""
    deals = []
    start = 0
    while True:
        params = {
            "filter[STAGE_ID]": _stage_filter_value(category_id, "WON"),
            "filter[>=CLOSEDATE]": date_from.isoformat(),
            "filter[<=CLOSEDATE]": date_to.isoformat(),
            "select[]": ["ID", "TITLE", "OPPORTUNITY", "CURRENCY_ID", "CLOSEDATE", "DATE_CREATE", "SOURCE_ID", "UTM_SOURCE"] + seg_select(),
            "order[CLOSEDATE]": "DESC",
            "start": start,
        }
        r = requests.get(WEBHOOK_URL + "crm.deal.list", params=params, timeout=30)
        r.raise_for_status()
        payload = r.json()
        if "error" in payload:
            raise RuntimeError(f"Bitrix24 error: {payload.get('error_description', payload['error'])}")
        batch = payload.get("result", [])
        deals.extend(batch)
        nxt = payload.get("next")
        if nxt is None or not batch:
            break
        start = nxt
        time.sleep(0.5)  # ввічливість до ліміту Bitrix24 (~2 запити/сек на вебхук)
    return deals


def _parse_bitrix_datetime(s):
    """'2026-08-13T03:00:00+03:00' -> datetime, або None якщо не парситься."""
    if not s:
        return None
    try:
        return datetime.fromisoformat(s)
    except (ValueError, TypeError):
        return None


def rollup_time_to_close(deals):
    """#7 — днів від створення угоди до WON. ТІЛЬКИ для угод, де ОБИДВІ дати
    парсяться і DATE_CREATE <= CLOSEDATE (захист від сміттєвих значень —
    якщо раптом навпаки, це явно не реальний час закриття, пропускаємо, а
    не рахуємо як від'ємне число днів)."""
    days_list = []
    for d in deals:
        created = _parse_bitrix_datetime(d.get("DATE_CREATE"))
        closed = _parse_bitrix_datetime(d.get("CLOSEDATE"))
        if not created or not closed or closed < created:
            continue
        days_list.append((closed - created).days)
    if not days_list:
        return {"avgDays": None, "medianDays": None, "sampleSize": 0}
    return {
        "avgDays": round(sum(days_list) / len(days_list), 1),
        "medianDays": round(statistics.median(days_list), 1),
        "sampleSize": len(days_list),
    }


def rollup_deals(deals):
    """Виручка/середній чек/медіана — тільки UAH-угоди рахуємо в сумі;
    угоди в іншій валюті рахуємо окремо, а не конвертуємо на око.
    Повертає й сирий список сум (amounts) — потрібен, щоб рахувати СПРАВЖНЮ
    медіану по об'єднаній групі (ОПТ/Роздріб), а не "медіану медіан" по
    кожній воронці окремо (це різні, і часом дуже різні, числа)."""
    uah_amounts = []
    other_currency_count = 0
    for d in deals:
        if d.get("CURRENCY_ID") != "UAH":
            other_currency_count += 1
            continue
        try:
            uah_amounts.append(float(d.get("OPPORTUNITY") or 0))
        except (TypeError, ValueError):
            continue

    revenue = sum(uah_amounts)
    count = len(uah_amounts)
    avg_check = round(revenue / count, 2) if count else None
    median_check = round(statistics.median(uah_amounts), 2) if count else None

    top5 = sorted(
        [d for d in deals if d.get("CURRENCY_ID") == "UAH"],
        key=lambda d: -(float(d.get("OPPORTUNITY") or 0))
    )[:5]
    top5_out = [{"id": d.get("ID"), "title": d.get("TITLE"), "amount": float(d.get("OPPORTUNITY") or 0)} for d in top5]

    return {
        "deals": count,
        "revenue": round(revenue, 2),
        "avgCheck": avg_check,
        "medianCheck": median_check,
        "otherCurrencyDealsSkipped": other_currency_count,
        "top5": top5_out,
        "_amounts": uah_amounts,  # службове поле, видаляється перед записом у файл
    }


# ══ v7.52: сегмент угоди B2B / B2C — поле угоди «Категорія замовлення» (+ запасний варіант за воронкою) ══
SEG_FIELD_LABELS = ("категорія замовлення", "категория заказа")
_SEG = None


def segment_field():
    """(код поля, {ID пункту списку: 'b2b'|'b2c'}) — поле шукаємо за назвою в crm.deal.fields
    (або явно: змінна CRM_SEGMENT_FIELD=UF_CRM_…). Нема поля → (None, {})."""
    global _SEG
    if _SEG is not None:
        return _SEG
    code, items = os.environ.get("CRM_SEGMENT_FIELD") or None, {}
    try:
        r = requests.get(WEBHOOK_URL + "crm.deal.fields", timeout=30)
        r.raise_for_status()
        fields = r.json().get("result") or {}
        if not code:
            for k, f in fields.items():
                labels = " ".join(str(f.get(x) or "") for x in ("formLabel", "listLabel", "editFormLabel", "filterLabel", "title")).lower()
                if any(l in labels for l in SEG_FIELD_LABELS):
                    code = k
                    break
        if code and code in fields:
            for it in fields[code].get("items") or []:
                items[str(it.get("ID"))] = seg_from_label(it.get("VALUE"))
        its = (fields.get(code) or {}).get("items") or [] if code else []
        print(f"[CRM] Сегмент B2B/B2C: поле {code or '— не знайдено (лише за воронкою)'}"
              + (" · пункти: " + ", ".join(f"{it.get('VALUE')} → {items.get(str(it.get('ID'))) or '?'}" for it in its) if its else ""))
    except Exception as e:
        print(f"[CRM] ⚠ Сегмент B2B/B2C: не вдалося прочитати поля угод: {e}")
    _SEG = (code, items)
    return _SEG


def seg_from_label(v):
    t = str(v or "").lower()
    if any(m in t for m in ("роздр", "розн", "b2c", "retail", "магаз")):
        return "b2c"
    if any(m in t for m in ("опт", "b2b", "вироб", "произв", "корпор", "дилер", "компан")):
        return "b2b"
    return ""


def seg_select():
    code, _ = segment_field()
    return [code] if code else []


def deal_segment(d, cat=None):
    """'b2b' | 'b2c' | '' — спершу поле «Категорія замовлення», інакше воронка: 24 → B2B, 18/32 → B2C, 0 (скринінг) → ''."""
    code, items = segment_field()
    if code:
        v = d.get(code)
        if isinstance(v, list):
            v = v[0] if v else None
        if v not in (None, "", "0", 0):
            g = items.get(str(v)) or seg_from_label(v)
            if g:
                return g
    c = cat if cat is not None else d.get("_cat", d.get("CATEGORY_ID"))
    try:
        c = int(c)
    except (TypeError, ValueError):
        return ""
    return "b2b" if c == 24 else "b2c" if c in (18, 32) else ""


def fetch_stage_list(category_id):
    """Стадії воронки з семантикою (S=успіх, F=провал, process=у роботі).
    Динамічно, не хардкодимо — стадії можуть змінюватись у Bitrix24.
    Категорія 0 (дефолтна) — поле називається просто "DEAL_STAGE", без
    суфікса; усі інші — "DEAL_STAGE_{id}"."""
    r = requests.get(
        WEBHOOK_URL + "crm.status.list",
        params={"filter[ENTITY_ID]": _stage_entity_id(category_id)},
        timeout=30,
    )
    r.raise_for_status()
    payload = r.json()
    if "error" in payload:
        raise RuntimeError(f"Bitrix24 error: {payload.get('error_description', payload['error'])}")
    return payload.get("result", [])


# ── Тіри за сумою угоди (грн) — узгоджено з користувачем 14.08.2026 ────────
# НЕ прив'язано до конкретного клієнта/контакту (жодних персональних даних
# не тягнемо) — це чиста класифікація КОЖНОЇ окремої угоди за розміром.
TIERS = [
    ("small", "Дрібні (<10К)", 0, 10_000),
    ("medium", "Середні (10К–100К)", 10_000, 100_000),
    ("mega", "Мега-опт (>100К)", 100_000, float("inf")),
]


def classify_tier(amount):
    for key, label, lo, hi in TIERS:
        if lo <= amount < hi:
            return key, label
    return TIERS[-1][0], TIERS[-1][1]


def rollup_tiers(amounts):
    """К-сть і сумарна виручка по трьох тірах — amounts це просто список
    сум угод (UAH), без жодного зв'язку з тим, ЧИЯ це угода."""
    buckets = {t[0]: {"label": t[1], "deals": 0, "revenue": 0.0} for t in TIERS}
    for a in amounts:
        key, _ = classify_tier(a)
        buckets[key]["deals"] += 1
        buckets[key]["revenue"] += a
    return [{"tier": k, **v, "revenue": round(v["revenue"], 2)} for k, v in buckets.items()]


# Дрібніші бакети — для повноцінної гістограми розподілу сум угод (не тільки
# 3 грубих тіри вище). Межі емпіричні, під типовий розподіл цієї компанії
# (переважна більшість угод — дрібні кастомні замовлення, тому нижні бакети
# густіші за верхні).
HISTOGRAM_BUCKETS = [
    ("b1", "<1К", 0, 1_000),
    ("b2", "1К–2К", 1_000, 2_000),
    ("b3", "2К–5К", 2_000, 5_000),
    ("b4", "5К–10К", 5_000, 10_000),
    ("b5", "10К–25К", 10_000, 25_000),
    ("b6", "25К–50К", 25_000, 50_000),
    ("b7", "50К–100К", 50_000, 100_000),
    ("b8", "100К–300К", 100_000, 300_000),
    ("b9", ">300К", 300_000, float("inf")),
]


def rollup_histogram(amounts):
    """К-сть угод по дев'яти дрібніших бакетах суми — для #9 (гістограма
    розподілу), на відміну від грубих 3 тірів вище. Той самий принцип:
    рахуємо ТІЛЬКИ по сумі угоди, без клієнтських ID."""
    buckets = {b[0]: {"label": b[1], "deals": 0} for b in HISTOGRAM_BUCKETS}
    for a in amounts:
        for key, label, lo, hi in HISTOGRAM_BUCKETS:
            if lo <= a < hi:
                buckets[key]["deals"] += 1
                break
        else:
            buckets[HISTOGRAM_BUCKETS[-1][0]]["deals"] += 1
    return [{"bucket": k, **v} for k, v in buckets.items()]


def fetch_all_deals_for_month(category_id, date_from, date_to):
    """Усі угоди воронки за період — БЕЗ фільтра по стадії (потрібно бачити
    і WON, і LOSE, і всі варіанти "не склалось"). Легкий select — тільки
    ID/STAGE_ID/CLOSEDATE, без суми (тут гроші не рахуємо, тільки причини).

    Припущення: CLOSEDATE так само надійний для LOSE-стадій, як і для WON
    (перевірено емпірично тільки для WON — див. коментар на початку файлу).
    Якщо колись з'ясується, що для LOSE це не так, деякі відмови можуть
    приписатись не тому місяцю — не критично для першої версії аналітики."""
    deals = []
    start = 0
    while True:
        params = {
            "filter[CATEGORY_ID]": category_id,
            "filter[>=CLOSEDATE]": date_from.isoformat(),
            "filter[<=CLOSEDATE]": date_to.isoformat(),
            "select[]": ["ID", "STAGE_ID", "SOURCE_ID", "UTM_SOURCE"],  # SOURCE/UTM — v4.5, канали залучення
            "start": start,
        }
        r = requests.get(WEBHOOK_URL + "crm.deal.list", params=params, timeout=30)
        r.raise_for_status()
        payload = r.json()
        if "error" in payload:
            raise RuntimeError(f"Bitrix24 error: {payload.get('error_description', payload['error'])}")
        batch = payload.get("result", [])
        deals.extend(batch)
        nxt = payload.get("next")
        if nxt is None or not batch:
            break
        start = nxt
        time.sleep(0.5)
    return deals


# ── v4.5: Канали залучення (SOURCE_ID / UTM_SOURCE) ────────────────────────
# Тільки агрегати по каналу — жодних контактів/компаній (та сама умова
# "без персональних даних", що й для тірів).
JUNK_MARKERS = ("спам", "мусор", "дубл", "ошибк", "помилк")


def fetch_source_names():
    """STATUS_ID → назва джерела (crm.status.list, ENTITY_ID=SOURCE). Помилка → {}."""
    try:
        r = requests.get(WEBHOOK_URL + "crm.status.list", params={"filter[ENTITY_ID]": "SOURCE"}, timeout=30)
        r.raise_for_status()
        payload = r.json()
        return {s["STATUS_ID"]: s.get("NAME") or s["STATUS_ID"] for s in payload.get("result", [])}
    except Exception as e:
        print(f"[CRM] ⚠ Довідник джерел недоступний: {e}")
        return {}


def rollup_sources(all_by_cat, stages_by_cat, won_by_cat, source_names):
    """Воронка по каналу за місяць (угоди, закриті в місяці — той самий фільтр
    CLOSEDATE, що й у причинах відмов):
      reviewed  — усі закриті угоди каналу (воронки 0+24+18+32)
      won       — WON у 24/18/32 (WON категорії 0 = пройшов скринінг і
                  переїхав у продажну воронку — НЕ рахуємо як продаж)
      lost      — провальні стадії (SEMANTICS=F) у всіх 4 воронках
      junk      — з них спам/мусор/дублі/помилки (сміттєвий трафік каналу)
      revenue   — сума WON (UAH) з 24/18/32, окремо ОПТ/Роздріб
      winRate   — won / (won + lost), % — "з закритих звернень скільки стали продажем"
      junkShare — junk / reviewed, %
    """
    out = {}

    def row(src_id):
        key = src_id or "—"
        if key not in out:
            out[key] = {"source": key, "name": source_names.get(src_id, src_id) if src_id else "Не вказано",
                        "reviewed": 0, "won": 0, "lost": 0, "junk": 0,
                        "wonWholesale": 0, "wonRetail": 0,
                        "revenue": 0.0, "revenueWholesale": 0.0, "revenueRetail": 0.0}
        return out[key]

    for cat_key, deals in all_by_cat.items():
        cat_id = int(cat_key)
        stage_list = stages_by_cat.get(cat_key, [])
        sem = {s["STATUS_ID"]: s.get("SEMANTICS") for s in stage_list}
        names = {s["STATUS_ID"]: (s.get("NAME") or "").lower() for s in stage_list}
        for d in deals:
            r = row(d.get("SOURCE_ID"))
            r["reviewed"] += 1
            st = d.get("STAGE_ID")
            if sem.get(st) == "F":
                r["lost"] += 1
                if any(m in names.get(st, "") for m in JUNK_MARKERS):
                    r["junk"] += 1
            elif sem.get(st) == "S" and cat_id != 0:
                r["won"] += 1

    for cat_key, deals in won_by_cat.items():
        group = CATEGORIES.get(int(cat_key), ("", ""))[1]
        for d in deals:
            if d.get("CURRENCY_ID") != "UAH":
                continue
            try:
                amt = float(d.get("OPPORTUNITY") or 0)
            except (TypeError, ValueError):
                continue
            r = row(d.get("SOURCE_ID"))
            r["revenue"] += amt
            if group == "wholesale":
                r["revenueWholesale"] += amt
                r["wonWholesale"] += 1
            elif group == "retail":
                r["revenueRetail"] += amt
                r["wonRetail"] += 1

    rows = []
    for r in out.values():
        closed = r["won"] + r["lost"]
        r["winRate"] = round(r["won"] / closed * 100, 1) if closed else None
        r["junkShare"] = round(r["junk"] / r["reviewed"] * 100, 1) if r["reviewed"] else None
        n_won_uah = r["wonWholesale"] + r["wonRetail"]
        r["avgCheck"] = round(r["revenue"] / n_won_uah, 2) if n_won_uah else None
        for k in ("revenue", "revenueWholesale", "revenueRetail"):
            r[k] = round(r[k], 2)
        rows.append(r)
    rows.sort(key=lambda x: (-x["revenue"], -x["reviewed"]))
    return rows


def rollup_utm(all_by_cat, won_by_cat, top_n=15):
    """Те саме, але по UTM_SOURCE (якщо заповнюється) — топ-N за к-стю звернень."""
    agg = {}
    for deals in all_by_cat.values():
        for d in deals:
            u = (d.get("UTM_SOURCE") or "").strip()
            if not u:
                continue
            a = agg.setdefault(u, {"utm": u, "reviewed": 0, "won": 0, "revenue": 0.0})
            a["reviewed"] += 1
    for deals in won_by_cat.values():
        for d in deals:
            u = (d.get("UTM_SOURCE") or "").strip()
            if not u or d.get("CURRENCY_ID") != "UAH":
                continue
            a = agg.setdefault(u, {"utm": u, "reviewed": 0, "won": 0, "revenue": 0.0})
            a["won"] += 1
            try:
                a["revenue"] += float(d.get("OPPORTUNITY") or 0)
            except (TypeError, ValueError):
                pass
    rows = sorted(agg.values(), key=lambda x: -x["reviewed"])[:top_n]
    for r in rows:
        r["revenue"] = round(r["revenue"], 2)
    return rows


def rollup_loss_reasons(deals, stage_list):
    """Групує угоди по причині відмови — назва стадії з ВЕРХНЬОРІВНЕВИМ
    SEMANTICS='F' (провал). ВАЖЛИВО: не EXTRA.SEMANTICS! Той приймає кілька
    різних значень для програних угод ('failure' лише для самої стадії
    LOSE, а змістовні причини на кшталт 'НЕ актуально'/'НЕ відповідає'
    мають EXTRA.SEMANTICS='apology') — фільтр по EXTRA.SEMANTICS=='failure'
    ловив би тільки ДОРОГО і губив половину реальних причин відмови."""
    failure_stages = {s["STATUS_ID"]: s["NAME"] for s in stage_list if s.get("SEMANTICS") == "F"}
    counts = {}
    for d in deals:
        stage_id = d.get("STAGE_ID")
        if stage_id in failure_stages:
            reason = failure_stages[stage_id]
            counts[reason] = counts.get(reason, 0) + 1
    out = [{"reason": r, "count": c} for r, c in counts.items()]
    out.sort(key=lambda x: -x["count"])
    return out


# ══ v4.6: Когорта угод, СТВОРЕНИХ у місяці (DATE_CREATE) ═══════════════════
# Те саме, що рахує Looker Studio-звіт маркетингу, але автоматично і без
# ручних фільтрів: воронка кваліфікації лідів, джерела/кампанії (UTM) з
# очікуваною та фактичною сумою, retention (клієнти, що повернулись), і
# "завислі" великі угоди, що спотворюють пайплайн.
# Персональні дані НЕ зберігаються: COMPANY_ID/CONTACT_ID використовуються
# лише в пам'яті, щоб перевірити "чи були в клієнта угоди раніше"; у JSON
# ідуть тільки агрегати.
COHORT_CATEGORIES = [0, 24, 18, 32]
DUP_TEST_MARKERS = ("дубл", "тестов")
NOT_QUALIFIED_MARKERS = ("спам", "мусор", "ошиб", "некоррект", "не берет", "не бере", "не отвечает",
                         "не відповідає", "не завершили")


def _num(v):
    try:
        return float(v or 0)
    except (TypeError, ValueError):
        return 0.0


def fetch_created_deals(category_id, date_from, date_to):
    """v7.8: batch-пагінація (до 2 500 угод за HTTP-запит) замість сторінок по 50 з паузою 0,5 с."""
    return _bx_list("crm.deal.list", {
        "filter[CATEGORY_ID]": category_id,
        "filter[>=DATE_CREATE]": date_from.isoformat(),
        "filter[<DATE_CREATE]": (date_to + timedelta(days=1)).isoformat(),
        "select[]": ["ID", "STAGE_ID", "STAGE_SEMANTIC_ID", "OPPORTUNITY", "CURRENCY_ID", "DATE_CREATE",
                     "SOURCE_ID", "UTM_SOURCE", "UTM_CAMPAIGN", "COMPANY_ID", "CONTACT_ID",
                     "IS_RETURN_CUSTOMER",    # v7.7: прапорець Bitrix «Повторна угода» (Y/N)
                     "CLOSEDATE"] + seg_select(),   # v7.40: дата закриття WON; v7.52: + поле сегмента B2B/B2C
    })


# ══ v7.7: «слони» — ключові клієнти (Влад/Олег, 21.10.2026) ══
# Клієнт = компанія угоди, інакше контакт. «Слон» — WON-виручка ≥ KEY_ACCOUNT_MIN за останні 365 днів
# у воронках 24/18/32, плюс ручний список KEY_ACCOUNT_IDS (секрет GitHub, напр. «c123,p456»; число без
# префікса = компанія). Контакти, що фігурують в угодах компанії-«слона», теж вважаються «слоном»
# (одна компанія — багато контактних осіб). Лише в пам'яті: ID клієнтів у JSON не потрапляють.
KEY_ACCOUNT_MIN = float(os.environ.get("KEY_ACCOUNT_MIN", "1000000"))
CAMPAIGN_DAILY_V = 7   # v7.7: рядки byCampaignDaily мають поле t ('' перша угода / 'r' повторна / 'k' «слон»)
                       # v7.33: + q (кваліфіковані) і a (в роботі + успішні) — як кроки воронки когорти
                       # v7.34: + campaignDeals — ID угод «в роботі + успішні» для провалу з таблиці ROI
                       # v7.52: + сегмент g ('b2b'/'b2c') у рядках і угодах, cohort.bySeg — воронка B2B / B2C
_KEYS = None


def _bx_get(method, params, tries=6):
    for a in range(tries):
        try:
            r = requests.get(WEBHOOK_URL + method, params=params, timeout=60)
            if r.status_code >= 500 or "QUERY_LIMIT_EXCEEDED" in r.text:
                raise RuntimeError(f"HTTP {r.status_code}")
            r.raise_for_status()
            j = r.json()
            if "error" in j:
                raise RuntimeError(j.get("error_description") or j["error"])
            return j
        except Exception as e:
            if a == tries - 1:
                raise
            print(f"  ↻ {method}: {e}, повтор {a + 1}/{tries}")
            time.sleep(3 * (a + 1))


def _bx_list(method, params):
    """Швидке вивантаження: перша сторінка дає total, решта — пачками по 50 сторінок через batch."""
    from urllib.parse import urlencode
    base = dict(params); base["order[ID]"] = "ASC"
    first = _bx_get(method, dict(base, start=0))
    rows, total = list(first.get("result") or []), int(first.get("total") or 0)
    starts = list(range(50, total, 50))
    for i in range(0, len(starts), 50):
        grp = starts[i:i + 50]
        cmd = {f"p{st}": method + "?" + urlencode(dict(base, start=st), doseq=True) for st in grp}
        res = {}
        for a in range(6):
            try:
                r = requests.post(WEBHOOK_URL + "batch", json={"halt": 0, "cmd": cmd}, timeout=180)
                if r.status_code >= 500:
                    raise RuntimeError(f"HTTP {r.status_code}")
                r.raise_for_status()
                res = ((r.json().get("result") or {}).get("result")) or {}
                break
            except Exception as e:
                print(f"  ↻ batch: {e}, повтор {a + 1}/6"); time.sleep(3 * (a + 1))
        for st in grp:
            part = res.get(f"p{st}")
            rows += part if isinstance(part, list) else (_bx_get(method, dict(base, start=st)).get("result") or [])
        time.sleep(0.3)
    seen, out = set(), []
    for r in rows:
        if r.get("ID") not in seen:
            seen.add(r.get("ID")); out.append(r)
    return out


def _ckey(d):
    co, ct = str(d.get("COMPANY_ID") or "0"), str(d.get("CONTACT_ID") or "0")
    return ("c" + co) if co not in ("0", "") else ("p" + ct) if ct not in ("0", "") else None


def key_accounts():
    """Множина ключів клієнтів-«слонів» ('c<id>' / 'p<id>'). Рахується один раз за запуск."""
    global _KEYS
    if _KEYS is not None:
        return _KEYS
    keys, rev, contacts_of = set(), {}, {}
    since = (date.today() - timedelta(days=365)).isoformat()
    try:
        for cat in (24, 18, 32):
            for d in _bx_list("crm.deal.list", {"filter[CATEGORY_ID]": cat, "filter[STAGE_SEMANTIC_ID]": "S",
                                                "filter[>=CLOSEDATE]": since,
                                                "select[]": ["ID", "COMPANY_ID", "CONTACT_ID", "OPPORTUNITY"]}):
                k = _ckey(d)
                if not k:
                    continue
                rev[k] = rev.get(k, 0.0) + _num(d.get("OPPORTUNITY"))
                ct = str(d.get("CONTACT_ID") or "0")
                if k.startswith("c") and ct not in ("0", ""):
                    contacts_of.setdefault(k, set()).add("p" + ct)
        keys = {k for k, v in rev.items() if v >= KEY_ACCOUNT_MIN}
    except Exception as e:
        print(f"[CRM] ⚠ «слони» не пораховано автоматично: {e}")
    for t in (os.environ.get("KEY_ACCOUNT_IDS") or "").replace(";", ",").replace(" ", ",").split(","):
        t = t.strip().lower()
        if t:
            keys.add(t if t[0] in "cp" else "c" + t)
    for k in list(keys):
        keys |= contacts_of.get(k, set())
    _KEYS = keys
    print(f"[CRM] «слони» (WON ≥ {KEY_ACCOUNT_MIN:,.0f} грн за 365 днів + ручний список): "
          f"{sum(1 for k in keys if k.startswith('c'))} компаній, {sum(1 for k in keys if k.startswith('p'))} контактів")
    return keys


def deal_type(d, keys):
    """'' — перша угода клієнта, 'r' — повторна (прапорець Bitrix IS_RETURN_CUSTOMER), 'k' — клієнт-«слон»."""
    k = _ckey(d)
    ct = str(d.get("CONTACT_ID") or "0")
    if (k and k in keys) or (ct not in ("0", "") and "p" + ct in keys):
        return "k"
    return "r" if str(d.get("IS_RETURN_CUSTOMER") or "").upper() == "Y" else ""


# ══ v5.0: щоденна розбивка UTM-кампаній (для довільного періоду на дашборді) ══
# Компактні рядки на (день створення, utm_source, utm_campaign, SOURCE_ID):
#   d — дата, us/uc — UTM source/campaign, s — SOURCE_ID (для угод без UTM),
#   n — нових угод, e — очікувана сума (не відмовлені), w — WON, ws — WON сума.
# Тільки агрегати, без ID угод і клієнтів.
def _is_qualified(d, sem, sname):
    """Той самий критерій, що й крок «Кваліфіковані» у воронці когорти: без дублів/тестів і без відмов «не лід»."""
    nm = (sname(d) or "").lower()
    if any(m in nm for m in DUP_TEST_MARKERS):
        return False
    return not (sem(d) == "F" and any(m in nm for m in NOT_QUALIFIED_MARKERS))


def rollup_campaign_daily(deals, sem, is_won, keys=None, sname=None):
    keys = key_accounts() if keys is None else keys
    m = {}
    for d in deals:
        t = deal_type(d, keys)
        g = deal_segment(d)   # v7.52
        k = ((d.get("DATE_CREATE") or "")[:10],
             (d.get("UTM_SOURCE") or "").strip(),
             (d.get("UTM_CAMPAIGN") or "").strip(),
             d.get("SOURCE_ID") or "", t, g)
        a = m.setdefault(k, {"d": k[0], "us": k[1], "uc": k[2], "s": k[3], "n": 0, "e": 0.0, "w": 0, "ws": 0.0})
        if t:
            a["t"] = t
        if g:
            a["g"] = g
        a["n"] += 1
        if sname is not None:   # v7.33
            q = _is_qualified(d, sem, sname)
            a["q"] = a.get("q", 0) + (1 if q else 0)
            a["a"] = a.get("a", 0) + (1 if q and sem(d) != "F" else 0)
        amt = _num(d.get("OPPORTUNITY"))
        if sem(d) != "F":
            a["e"] += amt
        if is_won(d):
            a["w"] += 1
            a["ws"] += amt
    out = []
    for a in m.values():
        a["e"], a["ws"] = round(a["e"], 2), round(a["ws"], 2)
        out.append(a)
    return sorted(out, key=lambda x: (x["d"], x["us"], x["uc"], x["s"], x.get("t", ""), x.get("g", "")))


def campaign_deal_list(deals, sem, is_won, sname, keys=None):
    """v7.34: угоди «в роботі + успішні» з UTM/джерелом — для провалу з таблиці ROI до ID угоди.
    v7.35: усі незакриті провалом (як колонка «Очік. сума»); дублі/тести без провалу позначені nq=1.
    Лише ID угоди, дата, стадія, сума (як у staleBigDeals) — без назв, клієнтів і контактів."""
    keys = key_accounts() if keys is None else keys
    out = []
    for d in deals:
        if sem(d) == "F":
            continue
        r = {"id": str(d.get("ID") or ""), "d": (d.get("DATE_CREATE") or "")[:10],
             "us": (d.get("UTM_SOURCE") or "").strip(), "uc": (d.get("UTM_CAMPAIGN") or "").strip(),
             "s": d.get("SOURCE_ID") or "", "st": sname(d) or "", "sum": round(_num(d.get("OPPORTUNITY")))}
        t = deal_type(d, keys)
        if t:
            r["t"] = t
        if is_won(d):
            r["w"] = 1
            cl = (d.get("CLOSEDATE") or "")[:10]   # v7.40: для WON CLOSEDATE = фактична дата закриття (див. шапку файлу)
            if cl:
                r["cl"] = cl
        if not _is_qualified(d, sem, sname):
            r["nq"] = 1
        g = deal_segment(d)   # v7.52
        if g:
            r["g"] = g
        out.append(r)
    return sorted(out, key=lambda x: (x["d"], x["id"]))


def compute_campaign_daily(month_start, month_end, with_deals=False):
    """Дешевий доповнювальний прохід для бекфілу: тільки створені угоди 4 воронок
    і їх стадії — без retention/воронок/завислих (≈ 10–30 с на місяць)."""
    deals, stage_sem, stage_nm = [], {}, {}
    for cat in COHORT_CATEGORIES:
        for s in fetch_stage_list(cat):
            stage_sem[s["STATUS_ID"]] = s.get("SEMANTICS")
            stage_nm[s["STATUS_ID"]] = s.get("NAME") or ""
        time.sleep(0.3)
        ds = fetch_created_deals(cat, month_start, month_end)
        for d in ds:
            d["_cat"] = cat
        deals.extend(ds)
        time.sleep(0.3)
    sem = lambda d: d.get("STAGE_SEMANTIC_ID") or stage_sem.get(d.get("STAGE_ID")) or "P"
    is_won = lambda d: sem(d) == "S" and d["_cat"] != 0
    sname = lambda d: stage_nm.get(d.get("STAGE_ID"), "")
    daily = rollup_campaign_daily(deals, sem, is_won, sname=sname)
    if not with_deals:
        return daily
    # v7.52: воронка кваліфікації окремо для B2B / B2C (без retention — він рахується лише в повному проході когорти)
    by_seg = {}
    for g in ("b2b", "b2c"):
        f_, st_ = cohort_funnel([d for d in deals if deal_segment(d) == g], sem, sname, is_won)
        by_seg[g] = {"funnel": f_, "funnelSteps": st_}
    return daily, campaign_deal_list(deals, sem, is_won, sname), by_seg


def _client_key(d):
    comp = str(d.get("COMPANY_ID") or "0")
    if comp not in ("0", ""):
        return ("COMPANY_ID", comp)
    cont = str(d.get("CONTACT_ID") or "0")
    if cont not in ("0", ""):
        return ("CONTACT_ID", cont)
    return None


def check_returning_clients(clients):
    """clients: {(field, id): earliest DATE_CREATE у когорті}. Через Bitrix
    `batch` (до 50 команд за запит) питаємо, чи були в клієнта угоди, створені
    РАНІШЕ. Повертає {(field,id): {"hadDeal": bool, "hadWon": bool}}."""
    out, items = {}, list(clients.items())
    for i in range(0, len(items), 50):
        chunk = items[i:i + 50]
        cmd = {}
        for j, ((field, cid), first_dt) in enumerate(chunk):
            cmd[f"c{j}"] = (f"crm.deal.list?filter[{field}]={cid}&filter[<DATE_CREATE]={first_dt}"
                            f"&select[]=ID&select[]=STAGE_SEMANTIC_ID&start=-1")
        try:
            r = requests.post(WEBHOOK_URL + "batch", json={"halt": 0, "cmd": cmd}, timeout=60)
            r.raise_for_status()
            res = (r.json().get("result") or {}).get("result") or {}
        except Exception as e:
            print(f"[CRM] ⚠ batch retention: {e}")
            res = {}
        for j, (key, _) in enumerate(chunk):
            rows = res.get(f"c{j}") or []
            if isinstance(rows, dict):
                rows = list(rows.values())
            out[key] = {"hadDeal": bool(rows), "hadWon": any(x.get("STAGE_SEMANTIC_ID") == "S" for x in rows)}
        time.sleep(0.5)
    return out


PIPELINE_TITLES = {0: "ЛИДЫ (первинний скринінг)", 24: "ОТДЕЛ ПРОДАЖ ПРОИЗВОДСТВО (ОПТ)",
                   18: "ОТДЕЛ ПРОДАЖ ТОВАРКА (Роздріб)", 32: "ОТДЕЛ ПРОДАЖ МАГАЗИН (Роздріб)"}


def fetch_stage_history(category_id, date_from):
    """v4.9.1: усі переходи між стадіями воронки з date_from (crm.stagehistory.list).
    Пагінація паралельно через batch (50 сторінок × 50 записів за запит).
    Повертає [{OWNER_ID, STAGE_ID, CATEGORY_ID}] або None, якщо метод недоступний."""
    base = {"entityTypeId": 2, "filter[CATEGORY_ID]": category_id,
            "filter[>=CREATED_TIME]": date_from.isoformat() + "T00:00:00",
            "order[ID]": "ASC", "select[]": ["OWNER_ID", "STAGE_ID", "CATEGORY_ID"]}
    try:
        r = requests.get(WEBHOOK_URL + "crm.stagehistory.list", params=dict(base, start=0), timeout=30)
        r.raise_for_status()
        p = r.json()
        if "error" in p:
            raise RuntimeError(p.get("error_description", p["error"]))
    except Exception as e:
        print(f"[CRM] ⚠ stagehistory {category_id}: {e} — воронка без історії переходів")
        return None
    res = p.get("result") or {}
    rows = list(res.get("items") if isinstance(res, dict) else res or [])
    total = int(p.get("total") or len(rows))
    starts = list(range(PAGE_SIZE, total, PAGE_SIZE))
    q = "&".join(f"{k}={v}" for k, v in base.items() if k != "select[]") + "&select[]=OWNER_ID&select[]=STAGE_ID&select[]=CATEGORY_ID"
    for i in range(0, len(starts), 50):
        cmd = {f"s{st}": f"crm.stagehistory.list?{q}&start={st}" for st in starts[i:i + 50]}
        for attempt in range(3):
            try:
                rb = requests.post(WEBHOOK_URL + "batch", json={"halt": 0, "cmd": cmd}, timeout=90)
                rb.raise_for_status()
                out = (rb.json().get("result") or {}).get("result") or {}
                break
            except Exception as e:
                print(f"[CRM] ⚠ stagehistory batch {category_id} (спроба {attempt + 1}): {e}")
                out = None
                time.sleep(2)
        if out is None:
            return None
        for k in cmd:
            v = out.get(k) or {}
            rows.extend(v.get("items", []) if isinstance(v, dict) else v)
        time.sleep(0.5)
    print(f"[CRM] Історія стадій воронки {category_id} з {date_from}: {len(rows)} переходів (total {total})")
    return rows


def build_pipelines(deals, stage_lists, history=None):
    """v4.9: воронки по стадіях для угод, СТВОРЕНИХ у періоді.
    stage_lists: {cat: [stage dicts з crm.status.list]} — порядок стадій за SORT.
    history: {cat: [переходи]} або None. v4.9.1: якщо є історія — для кожної угоди
    беремо НАЙДАЛЬШУ робочу стадію, до якої вона дійшла (з історії + поточна), тож
    reached = скільки угод реально дійшли до стадії, lostHere = скільки відмовились
    саме після неї. Воронка 0: угоди, що переїхали в 24/18/32, = «передано у продажі».
    Повертає [{id, title, total, method, stages:[{id,name,sem,count,sum,reached?,lostHere?}]}]."""
    history = history or {}
    by_owner = {}
    for cat, rows in history.items():
        if rows is None:
            continue
        for h in rows:
            by_owner.setdefault(str(h.get("OWNER_ID")), []).append((int(h.get("CATEGORY_ID") or cat), h.get("STAGE_ID")))
    out = []
    for cat in COHORT_CATEGORIES:
        sl = sorted(stage_lists.get(cat, []), key=lambda x: int(x.get("SORT") or 0))
        sem_of = {x["STATUS_ID"]: (x.get("SEMANTICS") or "P") for x in sl}
        p_ids = [x["STATUS_ID"] for x in sl if (x.get("SEMANTICS") or "P") not in ("S", "F")]
        p_idx = {sid: i for i, sid in enumerate(p_ids)}
        cnt = {x["STATUS_ID"]: [0, 0.0] for x in sl}
        mine = [d for d in deals if d.get("_cat") == cat]
        for d in mine:
            a = cnt.setdefault(d.get("STAGE_ID"), [0, 0.0])
            a[0] += 1
            a[1] += _num(d.get("OPPORTUNITY"))
        has_hist = history.get(cat) is not None
        reached = [0] * len(p_ids)
        lost_here = [0] * len(p_ids)
        handed = 0
        won_direct = 0
        if has_hist:
            for d in mine:
                visits = [st for c, st in by_owner.get(str(d.get("ID")), []) if c == cat]
                visits.append(d.get("STAGE_ID"))
                sm = sem_of.get(d.get("STAGE_ID"), "P")
                mx = max([p_idx[v] for v in visits if v in p_idx] or [0])
                if sm == "S":
                    # v4.9.2: менеджери часто переводять угоду в WON одразу з перших стадій.
                    # Класична воронка: успішна угода вважається такою, що пройшла ВСІ стадії;
                    # скільки з них «перестрибнули» — окремий показник wonDirect.
                    if mx == 0 and len(p_ids) > 1:
                        won_direct += 1
                    mx = len(p_ids) - 1
                for i in range(mx + 1):
                    reached[i] += 1
                if sm == "F" and p_ids:
                    lost_here[mx] += 1
            if cat == 0:
                # звернення, що пройшли скринінг і переїхали в продажні воронки
                moved = {str(d.get("ID")) for d in deals if d.get("_cat") != 0
                         and any(c == 0 for c, _ in by_owner.get(str(d.get("ID")), []))}
                handed = len(moved)
                for i in range(len(p_ids)):
                    reached[i] += handed
        stages = []
        for x in sl:
            sid = x["STATUS_ID"]
            row = {"id": sid, "name": x.get("NAME") or sid, "sem": x.get("SEMANTICS") or "P",
                   "count": cnt[sid][0], "sum": round(cnt[sid][1], 2)}
            if has_hist and sid in p_idx:
                row["reached"] = reached[p_idx[sid]]
                row["lostHere"] = lost_here[p_idx[sid]]
            if has_hist and cat == 0 and row["sem"] == "S":
                row["count"] += handed
                row["handedOver"] = handed
            stages.append(row)
        out.append({"id": cat, "title": PIPELINE_TITLES.get(cat, str(cat)), "total": len(mine) + handed,
                    "method": "history" if has_hist else "current", "v": 2,
                    "wonDirect": won_direct if has_hist else None, "stages": stages})
    return out


def fetch_histories(month_start):
    hist = {}
    for cat in COHORT_CATEGORIES:
        hist[cat] = fetch_stage_history(cat, month_start)
        time.sleep(0.3)
    return hist


def compute_pipelines(month_start, month_end):
    """Окремий дешевий прохід (для бекфілу місяців, де когорта вже є)."""
    deals, lists = [], {}
    for cat in COHORT_CATEGORIES:
        lists[cat] = fetch_stage_list(cat)
        time.sleep(0.3)
        ds = fetch_created_deals(cat, month_start, month_end)
        for d in ds:
            d["_cat"] = cat
        deals.extend(ds)
        time.sleep(0.3)
    return build_pipelines(deals, lists, fetch_histories(month_start))


def cohort_funnel(deals, sem, sname, is_won):
    """Воронка кваліфікації когорти + з яких стадій складається кожен крок (для плиток на дашборді)."""
    total = len(deals)
    clean = [d for d in deals if not any(m in sname(d).lower() for m in DUP_TEST_MARKERS)]
    qualified = [d for d in clean if not (sem(d) == "F" and any(m in sname(d).lower() for m in NOT_QUALIFIED_MARKERS))]
    active_won = [d for d in qualified if sem(d) != "F"]
    won = [d for d in active_won if is_won(d)]
    funnel = {"all": total, "clean": len(clean), "qualified": len(qualified),
              "activeOrWon": len(active_won), "won": len(won),
              "wonSum": round(sum(_num(d.get("OPPORTUNITY")) for d in won), 2),
              "expectedSumActiveWon": round(sum(_num(d.get("OPPORTUNITY")) for d in active_won), 2)}

    # v7.22: з яких стадій складається кожен крок воронки — для пояснень під плитками на дашборді
    def top_stages(lst, n=4):
        cnt = {}
        for d in lst:
            k = sname(d) or "?"
            cnt[k] = cnt.get(k, 0) + 1
        items = sorted(cnt.items(), key=lambda kv: -kv[1])
        return {"n": len(lst), "top": [[k, v] for k, v in items[:n]], "other": sum(v for _, v in items[n:])}
    ids = lambda lst: {id(d) for d in lst}
    s_clean, s_q, s_aw, s_won = ids(clean), ids(qualified), ids(active_won), ids(won)
    funnel_steps = {
        "clean": top_stages([d for d in deals if id(d) not in s_clean]),          # відняли: дублі, тести
        "qualified": top_stages([d for d in clean if id(d) not in s_q]),          # відняли: «не ліди»
        "activeOrWon": top_stages([d for d in qualified if id(d) not in s_aw]),   # відняли: бізнес-відмови
        "inWork": top_stages([d for d in active_won if id(d) not in s_won], 5),   # ще в роботі
        "won": top_stages(won, 3),
    }
    return funnel, funnel_steps


def process_created_cohort(month_start, month_end, source_names=None, stale_days=90, stale_min=1_000_000):
    source_names = source_names or {}
    deals, stage_names, stage_lists = [], {}, {}
    for cat in COHORT_CATEGORIES:
        try:
            stage_lists[cat] = fetch_stage_list(cat)
            for s in stage_lists[cat]:
                stage_names[s["STATUS_ID"]] = (s.get("NAME") or "", s.get("SEMANTICS"))
            time.sleep(0.3)
            ds = fetch_created_deals(cat, month_start, month_end)
            for d in ds:
                d["_cat"] = cat
            deals.extend(ds)
            print(f"[CRM] Когорта (створені): воронка {cat} → {len(ds)}")
        except Exception as e:
            print(f"[CRM] ⚠ Когорта, воронка {cat}: {e}")
        time.sleep(0.3)

    def sem(d):
        return d.get("STAGE_SEMANTIC_ID") or stage_names.get(d.get("STAGE_ID"), ("", None))[1] or "P"

    def sname(d):
        return stage_names.get(d.get("STAGE_ID"), (d.get("STAGE_ID") or "", None))[0]

    def is_won(d):
        return sem(d) == "S" and d["_cat"] != 0  # WON воронки 0 = пройшов скринінг, не продаж

    # ── 1. Воронка кваліфікації ── (v7.52: винесено в cohort_funnel — те саме рахуємо й для B2B / B2C)
    funnel, funnel_steps = cohort_funnel(deals, sem, sname, is_won)

    # ── 2. Стадії (як таблиця "Все сделки по статусу") ──
    st = {}
    for d in deals:
        n = sname(d) or "?"
        a = st.setdefault(n, {"stage": n, "deals": 0, "sum": 0.0})
        a["deals"] += 1
        a["sum"] += _num(d.get("OPPORTUNITY"))
    by_stage = sorted(({**v, "sum": round(v["sum"], 2)} for v in st.values()), key=lambda x: -x["deals"])

    # ── 3. Джерела і UTM-кампанії (очікувана/фактична сума) ──
    def agg(keyf, namef):
        m = {}
        for d in deals:
            k = keyf(d)
            a = m.setdefault(k, {"key": k, "name": namef(k), "deals": 0, "expectedSum": 0.0, "won": 0, "wonSum": 0.0})
            a["deals"] += 1
            if sem(d) != "F":
                a["expectedSum"] += _num(d.get("OPPORTUNITY"))
            if is_won(d):
                a["won"] += 1
                a["wonSum"] += _num(d.get("OPPORTUNITY"))
        rows = []
        for a in m.values():
            a["expectedSum"] = round(a["expectedSum"], 2)
            a["wonSum"] = round(a["wonSum"], 2)
            rows.append(a)
        return sorted(rows, key=lambda x: (-x["wonSum"], -x["deals"]))

    by_source = agg(lambda d: d.get("SOURCE_ID") or "—",
                    lambda k: "Не вказано" if k == "—" else source_names.get(k, k))
    by_campaign = agg(lambda d: ((d.get("UTM_SOURCE") or "").strip() or "—") + " / " + ((d.get("UTM_CAMPAIGN") or "").strip() or "—"),
                      lambda k: k)
    by_campaign_daily = rollup_campaign_daily(deals, sem, is_won, sname=sname)
    campaign_deals = campaign_deal_list(deals, sem, is_won, sname)

    # ── 4. Retention: клієнти, у яких були угоди до цього місяця ──
    first_dt = {}
    for d in deals:
        k = _client_key(d)
        if not k:
            continue
        dt = (d.get("DATE_CREATE") or "")[:19]
        if k not in first_dt or dt < first_dt[k]:
            first_dt[k] = dt
    ret = check_returning_clients(first_dt) if first_dt else {}

    def seg(pred, base=None):
        ds = [d for d in (deals if base is None else base) if pred(d)]
        w = [d for d in ds if is_won(d)]
        closed = [d for d in ds if sem(d) in ("S", "F")]
        return {"deals": len(ds), "won": len(w), "wonSum": round(sum(_num(d.get("OPPORTUNITY")) for d in w), 2),
                "winRate": round(len(w) / len(closed) * 100, 1) if closed else None}

    def retention_of(base):
        keys_b = {_client_key(d) for d in base if _client_key(d)}
        rv = {k: v for k, v in ret.items() if k in keys_b}
        return {
            "clientsInCohort": len(keys_b),
            "returningClients": sum(1 for v in rv.values() if v["hadDeal"]),
            "repeatBuyers": sum(1 for v in rv.values() if v["hadWon"]),
            "noClientLinked": sum(1 for d in base if not _client_key(d)),
            "returning": seg(lambda d: (_client_key(d) in ret) and ret[_client_key(d)]["hadDeal"], base),
            "new": seg(lambda d: not ((_client_key(d) in ret) and ret[_client_key(d)]["hadDeal"]), base),
            "repeatPurchase": seg(lambda d: (_client_key(d) in ret) and ret[_client_key(d)]["hadWon"], base),
        }
    retention = retention_of(deals)
    retention["clientsInCohort"] = len(first_dt)

    # v7.52: та сама воронка + retention окремо для B2B і B2C (угоди скринінгу без поля сегмента — лише в «Усі»)
    by_seg = {}
    for g in ("b2b", "b2c"):
        sub = [d for d in deals if deal_segment(d) == g]
        f_, st_ = cohort_funnel(sub, sem, sname, is_won)
        by_seg[g] = {"funnel": f_, "funnelSteps": st_, "retention": retention_of(sub)}

    # ── 5. "Завислі" великі угоди (тільки ID/сума/стадія/дата — без назв) ──
    stale = []
    try:
        cutoff = (month_end - timedelta(days=stale_days)).isoformat()
        for cat in (24, 18, 32):
            r = requests.get(WEBHOOK_URL + "crm.deal.list", params={
                "filter[CATEGORY_ID]": cat, "filter[STAGE_SEMANTIC_ID]": "P",
                "filter[<DATE_CREATE]": cutoff, "filter[>=OPPORTUNITY]": stale_min,
                "select[]": ["ID", "STAGE_ID", "OPPORTUNITY", "DATE_CREATE"], "order[OPPORTUNITY]": "DESC"}, timeout=30)
            r.raise_for_status()
            for d in (r.json().get("result") or [])[:10]:
                stale.append({"id": d.get("ID"), "category": cat, "stage": stage_names.get(d.get("STAGE_ID"), (d.get("STAGE_ID"), None))[0],
                              "amount": _num(d.get("OPPORTUNITY")), "created": (d.get("DATE_CREATE") or "")[:10]})
            time.sleep(0.3)
        stale.sort(key=lambda x: -x["amount"])
    except Exception as e:
        print(f"[CRM] ⚠ stale deals: {e}")

    print(f"[CRM] ✓ Когорта: {funnel} | retention: {retention['returningClients']}/{retention['clientsInCohort']} клієнтів повернулись")
    return {"funnel": funnel, "funnelSteps": funnel_steps, "byStage": by_stage, "bySource": by_source, "byCampaign": by_campaign,
            "byCampaignDaily": by_campaign_daily, "campaignDailyV": CAMPAIGN_DAILY_V, "campaignDeals": campaign_deals,
            "keyAccounts": {"companies": sum(1 for k in key_accounts() if k.startswith("c")), "minRevenue12m": KEY_ACCOUNT_MIN},
            "retention": retention, "bySeg": by_seg, "staleBigDeals": stale[:10],
            "pipelines": build_pipelines(deals, stage_lists, fetch_histories(month_start)),
            "definitions": {
                "clean": "без стадій ДУБЛЬ / ТЕСТОВИЙ",
                "qualified": "clean мінус відмови: спам/мусор, помилкові, некоректні контакти, недодзвон, не завершили перв. контакт",
                "won": "WON у воронках 24/18/32 (WON воронки 0 — лише пройдений скринінг)",
                "returning": "у клієнта (компанія або контакт) є угоди, створені раніше",
                "repeatPurchase": "у клієнта раніше вже була УСПІШНА угода"}}


# ══ v4.8: списки ID угод по сегментах (для точкового аналізу) ══════════════
PORTAL_DEAL_URL = "https://easy3dprint.bitrix24.eu/crm/deal/details/{id}/"


def build_deal_lists(by_category):
    """WON-угоди місяця по групах (ОПТ/Роздріб) і тірах. Лише ID, дата створення (v7.40) і закриття,
    воронка і бакет суми (напр. '10К–25К') — БЕЗ точних сум і назв/клієнтів."""
    out = {"wholesale": {k[0]: [] for k in TIERS}, "retail": {k[0]: [] for k in TIERS}}
    for cat_key, c in by_category.items():
        group = c.get("group")
        if group not in out:
            continue
        for d in c.get("_deals", []):
            if d.get("CURRENCY_ID") != "UAH":
                continue
            amt = _num(d.get("OPPORTUNITY"))
            tier, _ = classify_tier(amt)
            bucket = next((lbl for _, lbl, lo, hi in HISTOGRAM_BUCKETS if lo <= amt < hi), HISTOGRAM_BUCKETS[-1][1])
            out[group][tier].append({"id": str(d.get("ID")), "closed": (d.get("CLOSEDATE") or "")[:10],
                                     "created": (d.get("DATE_CREATE") or "")[:10],   # v7.40: дата початку угоди
                                     "category": int(cat_key), "bucket": bucket,
                                     "g": deal_segment(d, int(cat_key))})   # v7.52: сегмент B2B/B2C
    for g in out.values():
        for lst in g.values():
            lst.sort(key=lambda x: x["closed"], reverse=True)
    return out


# ══ v4.8: поточний відкритий пайплайн (замість застарілого планувальника) ═══
def fetch_open_pipeline(stale_days=90):
    """Відкриті (SEMANTIC=P) угоди продажних воронок 24/18/32 зараз: к-сть і сума
    по стадіях + скільки з них "висять" довше stale_days."""
    from datetime import date as _d
    cutoff = (_d.today() - timedelta(days=stale_days)).isoformat()
    groups, ages_all = {}, []   # v7.43: вік відкритих угод (днів від створення до сьогодні)
    for cat_id, (label, group) in CATEGORIES.items():
        stages = {s["STATUS_ID"]: s.get("NAME") or s["STATUS_ID"] for s in fetch_stage_list(cat_id)}
        order = {sid: i for i, sid in enumerate(stages)}
        start, rows = 0, []
        while True:
            r = requests.get(WEBHOOK_URL + "crm.deal.list", params={
                "filter[CATEGORY_ID]": cat_id, "filter[STAGE_SEMANTIC_ID]": "P",
                "select[]": ["ID", "STAGE_ID", "OPPORTUNITY", "CURRENCY_ID", "DATE_CREATE"], "start": start}, timeout=30)
            r.raise_for_status()
            p = r.json()
            rows += p.get("result", [])
            if p.get("next") is None or not p.get("result"):
                break
            start = p["next"]
            time.sleep(0.5)
        g = groups.setdefault(group, {"deals": 0, "sum": 0.0, "stale": 0, "staleSum": 0.0, "stages": {}})
        for d in rows:
            amt = _num(d.get("OPPORTUNITY")) if d.get("CURRENCY_ID") in ("UAH", None, "") else 0.0
            st = stages.get(d.get("STAGE_ID"), d.get("STAGE_ID"))
            a = g["stages"].setdefault(st, {"stage": st, "deals": 0, "sum": 0.0, "_o": order.get(d.get("STAGE_ID"), 99)})
            a["deals"] += 1; a["sum"] += amt
            g["deals"] += 1; g["sum"] += amt
            if (d.get("DATE_CREATE") or "")[:10] < cutoff:
                g["stale"] += 1; g["staleSum"] += amt
            try:
                age = (_d.today() - _d.fromisoformat((d.get("DATE_CREATE") or "")[:10])).days
                g.setdefault("_ages", []).append(age); ages_all.append(age)
            except ValueError:
                pass
        time.sleep(0.3)
    def _age(a):
        if not a:
            return None
        a = sorted(a)
        return {"avg": round(sum(a) / len(a), 1), "med": a[len(a) // 2], "n": len(a)}
    for g in groups.values():
        g["age"] = _age(g.pop("_ages", []))
        g["stages"] = [{k: (round(v, 2) if isinstance(v, float) else v) for k, v in a.items() if k != "_o"}
                       for a in sorted(g["stages"].values(), key=lambda x: x["_o"])]
        g["sum"] = round(g["sum"], 2); g["staleSum"] = round(g["staleSum"], 2)
    return {"asOf": datetime.utcnow().strftime("%Y-%m-%dT%H:%M:%SZ"), "staleDays": stale_days, "groups": groups,
            "age": _age(ages_all)}   # v7.43: сер./медіана днів «життя» відкритих угод зараз


# ══ v7.44: «Швидкість угод» — дні угод помісячно (3 метрики), лише агрегати ═══
DEAL_AGE_FROM = "2025-01-01"          # з якої дати створення беремо угоди (+ усі відкриті, будь-якої дати)
DEAL_AGE_SERIES_FROM = "2026-01"      # з якого місяця рахуємо ряд
DEAL_AGE_REFRESH_HOURS = float(os.environ.get("CRM_DEAL_AGE_REFRESH_HOURS", "20"))


def _list_deals(params):
    start, rows = 0, []
    while True:
        r = requests.get(WEBHOOK_URL + "crm.deal.list", params={**params, "start": start}, timeout=60)
        r.raise_for_status()
        p = r.json()
        rows += p.get("result", [])
        if p.get("next") is None or not p.get("result"):
            return rows
        start = p["next"]
        time.sleep(0.4)


def _age_stats(vals):
    if not vals:
        return None
    v = sorted(vals)
    return {"avg": round(sum(v) / len(v), 1), "med": v[len(v) // 2], "n": len(v)}


# ══ v7.53: трекер суми угоди «очікувана → фактична» ═══════════════════════
# Bitrix не віддає історію зміни суми (OPPORTUNITY) через API, тому щодня (разом із «Швидкістю угод», без
# додаткових запитів) запам'ятовуємо суму й стадію кожної ВІДКРИТОЇ угоди воронок продажу, а при закритті — фінал.
# data/deal_amounts.json: {id: {c: створена, cat, g: сегмент, h: [[дата, сума, стадія], …] — лише коли сума
# або стадія змінились, x: [дата закриття, фінальна сума, 'S'|'F']}}. Лише ID і суми — без назв/клієнтів.
DEAL_AMOUNTS = Path(__file__).parent / "data" / "deal_amounts.json"
_AMT_SNAP = []


def update_amount_tracker(today):
    if not _AMT_SNAP:
        return
    try:
        doc = json.loads(DEAL_AMOUNTS.read_text(encoding="utf-8")) if DEAL_AMOUNTS.exists() else {}
    except Exception:
        doc = {}
    D = doc.get("deals") or {}
    t = today.isoformat()
    new = chg = fin = 0
    for did, cat, st, sem, amt, cr, cl, g in _AMT_SNAP:
        e = D.get(did)
        if sem == "P":
            if e is None:
                D[did] = {"c": cr, "cat": cat, "h": [[t, amt, st]], **({"g": g} if g else {})}
                new += 1
            elif "x" not in e and (e["h"][-1][1] != amt or e["h"][-1][2] != st):
                e["h"].append([t, amt, st])
                chg += 1
        elif e is not None and "x" not in e:   # угоду бачили відкритою — фіксуємо фінал
            e["x"] = [cl or t, amt, sem]
            fin += 1
    doc = {"v": 1, "since": doc.get("since") or t, "updated": t,
           "note": "щоденні зрізи суми відкритих угод (24/18/32): h — [дата, сума, стадія] при зміні, x — [закрита, фінальна сума, S/F]",
           "deals": D}
    DEAL_AMOUNTS.parent.mkdir(parents=True, exist_ok=True)
    DEAL_AMOUNTS.write_text(json.dumps(doc, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(f"[CRM] ✓ Трекер сум: +{new} нових відкритих, {chg} змін суми/стадії, {fin} закрито · усього {len(D)} угод")


def compute_deal_age_series(today):
    """Угоди воронок продажу (24/18/32), без дублів/тестів. Дата закриття: WON — CLOSEDATE (перевірено),
    провал — MOVED_TIME (час переходу в фінальну стадію; CLOSEDATE у провалених не завжди оновлюється).
    Для кожного місяця M (кінець E = останній день або сьогодні):
      openEnd  — угоди, відкриті на кінець M: вік E − створення;
      cohort   — угоди, СТВОРЕНІ в M: скільки днів «прожили» (закриті — до закриття, відкриті — до сьогодні);
      closed   — угоди, ЗАКРИТІ в M (WON + провал): дні від створення до закриття (+ окремо WON / провал).
    Повертає лише агрегати (сер./медіана/к-сть), без ID."""
    sel = ["ID", "DATE_CREATE", "STAGE_ID", "STAGE_SEMANTIC_ID", "CLOSEDATE", "MOVED_TIME",
           "OPPORTUNITY", "CURRENCY_ID"] + seg_select()   # v7.53: + сума — для трекера «очікувана → фактична»
    deals = {}
    _AMT_SNAP.clear()
    for cat in CATEGORIES:
        raw_names = {s["STATUS_ID"]: (s.get("NAME") or "") for s in fetch_stage_list(cat)}
        names = {k: v.lower() for k, v in raw_names.items()}
        batches = [
            {"filter[CATEGORY_ID]": cat, "filter[>=DATE_CREATE]": DEAL_AGE_FROM},
            {"filter[CATEGORY_ID]": cat, "filter[STAGE_SEMANTIC_ID]": "P"},
            {"filter[CATEGORY_ID]": cat, "filter[<DATE_CREATE]": DEAL_AGE_FROM, "filter[>=MOVED_TIME]": DEAL_AGE_SERIES_FROM + "-01"},
        ]
        for b in batches:
            for d in _list_deals({**b, "select[]": sel}):
                nm = names.get(d.get("STAGE_ID"), "")
                if any(m in nm for m in DUP_TEST_MARKERS):
                    continue
                try:
                    cr = date.fromisoformat((d.get("DATE_CREATE") or "")[:10])
                except ValueError:
                    continue
                sem, cl = d.get("STAGE_SEMANTIC_ID") or "P", None
                if sem in ("S", "F"):
                    raw = (d.get("CLOSEDATE") if sem == "S" else (d.get("MOVED_TIME") or d.get("CLOSEDATE"))) or ""
                    try:
                        cl = date.fromisoformat(raw[:10])
                    except ValueError:
                        cl = None
                    if cl is None or cl < cr:
                        cl = max(cr, cl or cr)
                deals[str(d.get("ID"))] = (cr, cl, sem, deal_segment(d, cat))   # v7.52: + сегмент
                if (d.get("CURRENCY_ID") or "UAH") == "UAH":   # v7.53: зріз суми для трекера
                    _AMT_SNAP.append((str(d.get("ID")), cat, " ".join(raw_names.get(d.get("STAGE_ID"), "").split()), sem,
                                      round(_num(d.get("OPPORTUNITY"))), cr.isoformat(), cl.isoformat() if cl else None,
                                      deal_segment(d, cat)))
        time.sleep(0.3)
    def series(pool):
        out, y, m = {}, int(DEAL_AGE_SERIES_FROM[:4]), int(DEAL_AGE_SERIES_FROM[5:])
        while (y, m) <= (today.year, today.month):
            ms = date(y, m, 1)
            me = min(date(y, m, monthrange(y, m)[1]), today)
            open_end, coh, closed, cw, cf = [], [], [], [], []
            for cr, cl, sem, _g in pool:
                if cr <= me and (cl is None or cl > me):
                    open_end.append((me - cr).days)
                if ms <= cr <= me:
                    coh.append(((cl if cl else today) - cr).days)
                if cl and ms <= cl <= me:
                    closed.append((cl - cr).days)
                    (cw if sem == "S" else cf).append((cl - cr).days)
            out[f"{y:04d}-{m:02d}"] = {"openEnd": _age_stats(open_end), "cohort": _age_stats(coh),
                                       "closed": _age_stats(closed), "closedWon": _age_stats(cw), "closedLost": _age_stats(cf)}
            y, m = (y + 1, 1) if m == 12 else (y, m + 1)
        return out
    out = series(list(deals.values()))
    for g in ("b2b", "b2c"):   # v7.52: ті самі метрики окремо для B2B / B2C
        for k, v in series([x for x in deals.values() if x[3] == g]).items():
            out.setdefault(k, {}).setdefault("seg", {})[g] = v
    print(f"[CRM] ✓ Швидкість угод: {len(deals)} угод, місяців {len(out)}")
    return {"asOf": datetime.utcnow().strftime("%Y-%m-%dT%H:%M:%SZ"), "from": DEAL_AGE_FROM, "months": out}


def process_month(month_start, month_end, month_key, complete):
    """Все, що рахується для ОДНОГО місяця (WON-угоди + причини відмов) —
    винесено з main() окремою функцією, щоб backfill-скрипт для минулих
    місяців міг перевикористати ту саму логіку, а не дублювати її."""
    by_category = {}
    for cat_id, (label, group) in CATEGORIES.items():
        print(f"[CRM] Воронка {cat_id} ({label})…")
        deals = fetch_won_deals(cat_id, month_start, month_end)
        rolled = rollup_deals(deals)
        time_to_close = rollup_time_to_close(deals)
        by_category[str(cat_id)] = {"label": label, "group": group, **rolled, "timeToClose": time_to_close, "_deals": deals}
        print(f"[CRM]   ✓ {rolled['deals']} угод, {round(rolled['revenue']):,} грн, "
              f"сер.чек {rolled['avgCheck']}, медіана {rolled['medianCheck']}, "
              f"час закриття (сер./медіана) {time_to_close['avgDays']}/{time_to_close['medianDays']} дн.".replace(",", " "))
        time.sleep(0.5)

    # Групуємо по ОПТ/Роздріб — медіана рахується по ОБ'ЄДНАНИХ сирих сумах
    # групи (не по медіанах воронок), інакше з двома воронками в Роздрібі
    # вийде статистично некоректна "медіана медіан". Те саме для часу
    # закриття (#7) — рахуємо по ОБ'ЄДНАНОМУ списку угод групи.
    def merge_group(group_name):
        cats = [c for c in by_category.values() if c["group"] == group_name]
        all_amounts = [a for c in cats for a in c["_amounts"]]
        all_deals_raw = [d for c in cats for d in c["_deals"]]
        all_deals = len(all_amounts)
        all_revenue = sum(all_amounts)
        avg = round(all_revenue / all_deals, 2) if all_deals else None
        median = round(statistics.median(all_amounts), 2) if all_deals else None
        tiers = rollup_tiers(all_amounts)
        histogram = rollup_histogram(all_amounts)
        time_to_close = rollup_time_to_close(all_deals_raw)
        return {"deals": all_deals, "revenue": round(all_revenue, 2), "avgCheck": avg, "medianCheck": median, "tiers": tiers, "histogram": histogram, "timeToClose": time_to_close}

    # ── Причини відмов — окремий прохід по ВСІХ угодах місяця (не тільки
    # WON), бо треба бачити й LOSE/APOLOGY-стадії. Може зайняти помітно
    # більше запитів, ніж WON-угоди, оскільки провалених/у роботі угод
    # зазвичай більше, ніж успішних. Включає й категорію 0 "ЛИДЫ"
    # (первинний скринінг) — саме там основний обсяг відмов, вона НЕ бере
    # участі в розрахунку виручки/тірів вище. ──
    loss_reasons_by_cat = {}
    _all_by_cat, _stages_by_cat = {}, {}
    for cat_id, (label, group) in {**CATEGORIES, **SCREENING_CATEGORIES}.items():
        print(f"[CRM] Причини відмов, воронка {cat_id} ({label})…")
        stage_list = fetch_stage_list(cat_id)
        time.sleep(0.3)
        all_deals = fetch_all_deals_for_month(cat_id, month_start, month_end)
        _all_by_cat[str(cat_id)] = all_deals
        _stages_by_cat[str(cat_id)] = stage_list
        reasons = rollup_loss_reasons(all_deals, stage_list)
        total_lost = sum(r["count"] for r in reasons)
        # totalReviewed = усі угоди воронки за місяць (WON+LOSE+у роботі) —
        # знаменник для конверсії (#6) і потоку звернень (#13). Раніше
        # рахувалось (len(all_deals)) тільки для консольного логу, тепер
        # зберігаємо в JSON.
        loss_reasons_by_cat[str(cat_id)] = {
            "label": label, "group": group, "reasons": reasons,
            "totalLost": total_lost, "totalReviewed": len(all_deals),
        }
        print(f"[CRM]   ✓ {len(all_deals)} угод переглянуто, {total_lost} відмов, {len(reasons)} причин")
        time.sleep(0.3)

    def merge_reasons(group_name):
        cats = [c for c in loss_reasons_by_cat.values() if c["group"] == group_name]
        merged = {}
        for c in cats:
            for r in c["reasons"]:
                merged[r["reason"]] = merged.get(r["reason"], 0) + r["count"]
        out = [{"reason": r, "count": c} for r, c in merged.items()]
        out.sort(key=lambda x: -x["count"])
        return out

    def merge_reasons_all():
        """Причини відмов з УСІХ воронок разом (24+18+32+0) — безпечно
        сумувати, на відміну від виручки: відхилений лід за визначенням
        ніколи не став угодою деінде, подвійного рахунку тут немає (на
        відміну від WON у категорії 0, яку свідомо НЕ додаємо до виручки —
        підтверджено користувачем 24.08.2026: WON-угоди категорії 0
        переїжджають у 24/18/32 для виконання, тому рахувати виручку звідти
        було б задвоєнням)."""
        merged = {}
        for c in loss_reasons_by_cat.values():
            for r in c["reasons"]:
                merged[r["reason"]] = merged.get(r["reason"], 0) + r["count"]
        out = [{"reason": r, "count": c} for r, c in merged.items()]
        out.sort(key=lambda x: -x["count"])
        return out

    def sum_total_reviewed(group_name=None):
        """Сума totalReviewed — знаменник для конверсії (#6) і потоку
        звернень (#13). group_name=None -> по всіх 4 воронках разом."""
        cats = loss_reasons_by_cat.values() if group_name is None else \
            (c for c in loss_reasons_by_cat.values() if c["group"] == group_name)
        return sum(c.get("totalReviewed", 0) for c in cats)

    # ── v4.5: канали залучення ──
    try:
        source_names = fetch_source_names()
        won_by_cat = {k: v["_deals"] for k, v in by_category.items()}
        by_source = rollup_sources(_all_by_cat, _stages_by_cat, won_by_cat, source_names)
        by_utm = rollup_utm(_all_by_cat, won_by_cat)
        print(f"[CRM] ✓ Канали: {len(by_source)} джерел, UTM: {len(by_utm)}")
    except Exception as e:
        print(f"[CRM] ⚠ Канали не пораховано: {e}")
        by_source, by_utm, source_names = [], [], {}

    # ── v4.6: когорта створених у місяці угод (воронка, UTM, retention) ──
    try:
        _t = time.time()
        cohort = process_created_cohort(month_start, month_end, source_names)
        cohort["asOf"] = datetime.utcnow().strftime("%Y-%m-%dT%H:%M:%SZ")
        print(f"[CRM] ⏱ когорта {month_key}: {time.time() - _t:.0f} с")
    except Exception as e:
        print(f"[CRM] ⚠ Когорта не порахована: {e}")
        cohort = None

    return {
        "fetched_at": datetime.utcnow().strftime("%Y-%m-%dT%H:%M:%SZ"),
        "month": month_key,
        "bySource": by_source,
        "cohort": cohort,
        "byUtm": by_utm,
        "from": month_start.isoformat(),
        "to": month_end.isoformat(),
        "complete": complete,
        "wholesale": merge_group("wholesale"),
        "retail": merge_group("retail"),
        "dealLists": build_deal_lists(by_category),
        "byCategory": {k: {kk: vv for kk, vv in v.items() if kk not in ("_amounts", "_deals")} for k, v in by_category.items()},
        "lossReasonsWholesale": merge_reasons("wholesale"),
        "lossReasonsRetail": merge_reasons("retail"),
        "lossReasonsScreening": merge_reasons("screening"),
        "lossReasonsTotal": merge_reasons_all(),
        "lossReasonsByCategory": loss_reasons_by_cat,
        "totalReviewed": {
            "wholesale": sum_total_reviewed("wholesale"),
            "retail": sum_total_reviewed("retail"),
            "screening": sum_total_reviewed("screening"),
            "all": sum_total_reviewed(),
        },
    }


HISTORY = Path(__file__).parent / "data" / "crm_monthly_history.json"
MATURE_DAYS = int(os.environ.get("CRM_COHORT_MATURE_DAYS", "62"))        # скільки днів після кінця місяця «дозріває» когорта
COHORT_REFRESH_HOURS = float(os.environ.get("CRM_COHORT_REFRESH_HOURS", "20"))  # як часто перераховувати (≈ раз на добу)


def update_monthly_history(current, today):
    """v4.5 (24.09.2026): раніше crm_monthly_history.json наповнювався ТІЛЬКИ
    ручним бекфілом (останній — 25.08), тому всі тренди Bitrix закінчувались
    на неповному серпні, а вересня не було взагалі. Тепер щогодини:
      1) поточний місяць (вже порахований) → upsert в історію;
      2) будь-який МИНУЛИЙ місяць з complete=false (напр. серпень, знятий
         25.08) → перераховуємо за повний місяць один раз і фіксуємо."""
    history = {"months": []}
    if HISTORY.exists():
        try:
            history = json.loads(HISTORY.read_text(encoding="utf-8"))
        except Exception:
            history = {"months": []}
    months = {m["month"]: m for m in history.get("months", [])}
    months[current["month"]] = {k: v for k, v in current.items() if k != "pipeline"}

    for key, m in sorted(months.items()):
        if key == current["month"] or m.get("complete") is not False:
            continue
        y, mo = int(key[:4]), int(key[5:7])
        start, end = month_bounds(y, mo)  # повний місяць
        if end >= today:
            continue
        print(f"[CRM] Дофіналізую неповний місяць в історії: {key} ({start} → {end})")
        try:
            months[key] = process_month(start, end, key, True)
        except Exception as e:
            print(f"[CRM] ⚠ Не вдалось дофіналізувати {key}: {e}")

    # v7.25 (13.11.2026): когорта «створені в місяці → їхня ПОТОЧНА стадія» для минулих місяців більше не
    # заморожується на останньому запуску місяця. Угоди, створені наприкінці місяця, закриваються вже в
    # наступному (жовтень: 60 WON на 31.10 проти 101 у вивантаженні CRM 11.11). Тому когорти MATURE_MONTHS
    # останніх закритих місяців перераховуємо раз на добу; решта місяця (WON за датою закриття тощо) не змінюється.
    now = datetime.utcnow()
    try:
        names = None
        for key in sorted(months)[::-1]:
            m = months[key]
            y, mo = int(key[:4]), int(key[5:7])
            start, end = month_bounds(y, mo)
            if key == current["month"] or end >= today or (today - end).days > MATURE_DAYS or not m.get("cohort"):
                continue
            asof = (m["cohort"] or {}).get("asOf") or m.get("fetched_at") or ""
            try:
                age_h = (now - datetime.strptime(asof, "%Y-%m-%dT%H:%M:%SZ")).total_seconds() / 3600
            except ValueError:
                age_h = 1e9
            if age_h < COHORT_REFRESH_HOURS:
                continue
            names = names if names is not None else fetch_source_names()
            print(f"[CRM] Оновлюю когорту минулого місяця {key} (стадії на {asof or '—'})")
            t0 = time.time()
            c = process_created_cohort(start, end, names)
            c["asOf"] = now.strftime("%Y-%m-%dT%H:%M:%SZ")
            old_f = (m["cohort"] or {}).get("funnel") or {}
            m["cohort"] = c
            print(f"[CRM] ✓ {key}: WON {old_f.get('won')} → {c['funnel']['won']}, усі {old_f.get('all')} → {c['funnel']['all']} ({time.time() - t0:.0f} с)")
    except Exception as e:
        print(f"[CRM] ⚠ Оновлення когорт минулих місяців: {e}")

    history["months"] = sorted(months.values(), key=lambda m: m["month"])
    history["updated_at"] = datetime.utcnow().strftime("%Y-%m-%dT%H:%M:%SZ")
    HISTORY.write_text(json.dumps(history, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"[CRM] ✓ Історія: {[m['month'] for m in history['months']]}")


def main():
    if not WEBHOOK_URL or WEBHOOK_URL == "/":
        raise ValueError("BITRIX_WEBHOOK_URL не встановлено")

    today = date.today()
    month_start, month_end = month_bounds(today.year, today.month, cap_to=today)
    month_key = f"{today.year:04d}-{today.month:02d}"
    complete = month_end == date(today.year, today.month, monthrange(today.year, today.month)[1])
    print(f"[CRM] Місяць {month_key}: {month_start} → {month_end}")

    result = process_month(month_start, month_end, month_key, complete)
    try:
        result["pipeline"] = fetch_open_pipeline()
        print(f"[CRM] ✓ Відкритий пайплайн: { {k: v['deals'] for k, v in result['pipeline']['groups'].items()} }")
    except Exception as e:
        print(f"[CRM] ⚠ Пайплайн не отримано: {e}")

    # v7.44: «Швидкість угод» — важкий запит (усі угоди з 2025), тому раз на ~добу; між оновленнями беремо з попереднього файлу
    prev_age = None
    try:
        if OUTPUT.exists():
            prev_age = json.loads(OUTPUT.read_text(encoding="utf-8")).get("dealAge")
        fresh = False
        if prev_age and prev_age.get("asOf"):
            age_h = (datetime.utcnow() - datetime.strptime(prev_age["asOf"], "%Y-%m-%dT%H:%M:%SZ")).total_seconds() / 3600
            fresh = (age_h < DEAL_AGE_REFRESH_HOURS and month_key in (prev_age.get("months") or {})
                     and "seg" in (prev_age.get("months") or {}).get(month_key, {}))   # v7.52: старий формат без B2B/B2C — перерахувати
        result["dealAge"] = prev_age if fresh else compute_deal_age_series(today)
        if not fresh:
            try:
                update_amount_tracker(today)   # v7.53
            except Exception as e:
                print(f"[CRM] ⚠ Трекер сум: {e}")
    except Exception as e:
        print(f"[CRM] ⚠ Швидкість угод не пораховано: {e}")
        if prev_age:
            result["dealAge"] = prev_age

    OUTPUT.parent.mkdir(parents=True, exist_ok=True)
    OUTPUT.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"[CRM] ✓ Записано {OUTPUT}")

    update_monthly_history(result, today)
    print(f"[CRM] ОПТ: deals={result['wholesale']['deals']} avg={result['wholesale']['avgCheck']} median={result['wholesale']['medianCheck']}")
    print(f"[CRM] Роздріб: deals={result['retail']['deals']} avg={result['retail']['avgCheck']} median={result['retail']['medianCheck']}")


if __name__ == "__main__":
    main()
