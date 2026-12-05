"""Read the October, November and December workbooks into cleaned JSON."""
import json
import re
from datetime import datetime, date
from pathlib import Path

import openpyxl

ROOT = Path(__file__).resolve().parents[2]
SOURCE = ROOT / "excelDataBackup"
OUT = SOURCE / "_months.json"
FILES = [
    ("1 10 2026.xlsx", "202610", "October 2026"),
    ("1 11 2026.xlsx", "202611", "November 2026"),
    ("1 12 2026.xlsx", "202612", "December 2026"),
]
SKIP = {"SUPPLIER", "CUSTOMER", "OUT CASH", "SUMMERY", "PROFIT", "Sheet1", "Sheet2", "Sheet3", "emptys"}
SIZES = ("11.8", "15", "35", "45.4")


def num(value):
    if isinstance(value, bool):
        return 0.0
    try:
        return float(value)
    except (TypeError, ValueError):
        return 0.0


def text(value):
    return " ".join(str(value or "").replace("\n", " ").split()).strip()


def iso(value):
    if isinstance(value, datetime):
        return value.date().isoformat()
    if isinstance(value, date):
        return value.isoformat()
    raw = text(value).lstrip("`")
    if not raw or raw == "?":
        return ""
    for pattern in ("%Y-%m-%d", "%d/%m/%Y", "%d-%m-%Y"):
        try:
            return datetime.strptime(raw[:10], pattern).date().isoformat()
        except ValueError:
            pass
    compact = re.match(r"^(\d{1,2})/(\d)(\d{4})$", raw)
    if compact:
        day, month, year = compact.groups()
        return f"{year}-{int(month):02d}-{int(day):02d}"
    return ""


def sheet_from_formula(value):
    raw = text(value)
    if raw.startswith("="):
        raw = raw[1:]
    quoted = re.match(r"^'([^']+)'!", raw)
    if quoted:
        return quoted.group(1)
    plain = re.match(r"^([^!]+)!", raw)
    return plain.group(1) if plain else ""


def is_total(value):
    return text(value).upper() in {"TTL CYL", "TOTAL KGS", "TOTAL KG", "TOTAL"}


def layout(header):
    labels = [text(header[index] if index < len(header) else "").upper() for index in range(20)]
    if any("35" in label for label in labels):
        return {
            "counts": {"11.8": 3, "15": 4, "35": 5, "45.4": 6},
            "prices": {"11.8": 7, "15": 8, "35": 9, "45.4": 10},
            "cash": 16,
            "account": 17,
        }
    return {
        "counts": {"11.8": 3, "15": 4, "45.4": 5},
        "prices": {"11.8": 6, "15": 7, "45.4": 8},
        "cash": 13,
        "account": 14,
    }


def cell(row, index):
    if index < 0 or index >= len(row):
        return None
    return row[index]


def subsets(lines):
    found = []
    size = len(lines)
    if size > 16:
        return found
    for mask in range(1, 2 ** size):
        chosen = []
        total = 0.0
        for index in range(size):
            if mask & (1 << index):
                chosen.append(lines[index])
                total += lines[index]["amount"]
        found.append((round(total, 2), chosen))
    return found


def match_yaqoob(payments, expenses):
    yaqoob = [item for item in expenses if item["book"] == "yaqoob"]
    pool = [{"index": index, "amount": item["amount"], "description": item["description"]} for index, item in enumerate(yaqoob)]
    used = set()
    ordered = sorted([item for item in payments if item["cash"] >= 0.5], key=lambda item: item["cash"], reverse=True)
    for payment in ordered:
        available = [line for line in pool if line["index"] not in used]
        if not available or len(available) > 16:
            continue
        target = round(payment["cash"], 2)
        match = next((chosen for total, chosen in subsets(available) if abs(total - target) < 1), None)
        if not match:
            continue
        payment["cashNote"] = "; ".join(line["description"] for line in match if line["description"])
        used.update(line["index"] for line in match)
    kept = []
    for item in expenses:
        if item["book"] != "yaqoob":
            kept.append(item)
            continue
        index = yaqoob.index(item)
        if index not in used:
            kept.append(item)
    return kept


def parse_supplier(ws):
    opening_kg = 0.0
    opening_amount = 0.0
    receipts = []
    payments = []
    rows = list(ws.iter_rows(min_row=3, max_row=ws.max_row or 3, max_col=22, values_only=True))
    for offset, row in enumerate(rows, start=3):
        kg = num(cell(row, 2))
        rate = num(cell(row, 3))
        price = num(cell(row, 4))
        cash = round(max(num(cell(row, 6)), 0), 2)
        account = round(max(num(cell(row, 7)), 0), 2)
        when = iso(cell(row, 0))
        if kg >= 100 and rate < 50 and not when:
            opening_kg = kg
            opening_amount = round(price, 2)
            continue
        if kg >= 100 and rate >= 50:
            receipts.append({
                "row": offset,
                "date": when,
                "kg": round(kg, 2),
                "metricTons": round(num(cell(row, 1)), 3),
                "cylinderRate": rate,
                "price": round(price, 2),
                "cash": cash,
                "account": account,
            })
            continue
        if cash >= 0.5 or account >= 0.5:
            payments.append({
                "row": offset,
                "date": when,
                "cash": cash,
                "account": account,
                "cashNote": "",
            })
    irfan = []
    for offset, row in enumerate(rows, start=3):
        kg = num(cell(row, 16))
        rate = num(cell(row, 17))
        price = num(cell(row, 18))
        when = iso(cell(row, 14))
        if 500 <= kg <= 60000 and rate > 100 and price > 10000:
            irfan.append({
                "row": offset,
                "date": when,
                "kg": round(kg, 2),
                "metricTons": round(num(cell(row, 15)), 3),
                "cylinderRate": rate,
                "price": round(price, 2),
                "supplier": "Irfan",
            })
    return opening_kg, opening_amount, receipts, payments, irfan


def parse_customers(path):
    book = openpyxl.load_workbook(path, data_only=False, read_only=True)
    ws = book["CUSTOMER"]
    linked = []
    for row in ws.iter_rows(min_row=2, max_row=ws.max_row or 2, max_col=4, values_only=True):
        name = text(row[1] if len(row) > 1 else "")
        sheet = sheet_from_formula(row[2] if len(row) > 2 else "")
        if name or sheet:
            linked.append({"name": name, "sheet": sheet})
    book.close()
    return linked


def parse_ledger(ws):
    header = next(ws.iter_rows(min_row=1, max_row=1, max_col=20, values_only=True))
    lay = layout(header)
    balance_index = lay["account"] + 1
    sales = []
    payments = []
    bill_names = []
    opening = 0.0
    for offset, row in enumerate(ws.iter_rows(min_row=2, max_row=50, max_col=20, values_only=True), start=2):
        label = text(cell(row, 2))
        if is_total(label):
            continue
        counts = {key: int(round(num(cell(row, index)))) for key, index in lay["counts"].items()}
        counts = {key: count for key, count in counts.items() if count >= 1}
        cash = round(max(num(cell(row, lay["cash"])), 0), 2)
        account = round(max(num(cell(row, lay["account"])), 0), 2)
        row_text = " ".join(text(cell(row, index)) for index in range(min(len(row), 20))).upper()
        brought_forward = "PREV MONTH" in row_text or (
            offset == 2 and not counts and cash < 0.5 and account < 0.5 and not iso(cell(row, 0))
        )
        if brought_forward:
            opening = round(num(cell(row, balance_index)), 2)
            continue
        if not counts and cash < 0.5 and account < 0.5:
            continue
        if label and label not in bill_names:
            bill_names.append(label)
        entry = {
            "row": offset,
            "date": iso(cell(row, 0)),
            "invoiceNo": text(cell(row, 1)),
            "billName": label,
            "counts": counts,
            "prices": {key: round(num(cell(row, lay["prices"][key])), 2) for key in counts},
            "cash": cash,
            "account": account,
        }
        if counts:
            sales.append(entry)
        else:
            payments.append(entry)
    return sales, payments, bill_names, opening


def parse_cash(ws):
    books = [
        ("plant", 0, 1, 2, "CASH"),
        ("pocket", 4, 5, 6, "POCKET"),
        ("yaqoob", 8, 9, 10, "CASH"),
        ("wages", 12, 13, 14, "CASH"),
        ("home", 16, 17, 18, "CASH"),
    ]
    entries = []
    carried = {}
    for offset, row in enumerate(ws.iter_rows(min_row=2, max_row=ws.max_row or 2, max_col=20, values_only=True), start=2):
        for book, date_col, text_col, amount_col, account in books:
            amount = round(num(cell(row, amount_col)), 2)
            if amount < 0.5:
                continue
            when = iso(cell(row, date_col)) or carried.get(book, "")
            if when:
                carried[book] = when
            description = text(cell(row, text_col)) or {
                "plant": "Plant expense",
                "pocket": "Mujahid pocket",
                "yaqoob": "Yaqoob cash",
                "wages": "Wage or advance",
                "home": "Home expense",
            }[book]
            entries.append({
                "book": book,
                "account": account,
                "row": offset,
                "date": when,
                "description": description,
                "amount": amount,
            })
    return entries


def kg_of(counts):
    weights = {"11.8": 11.8, "15": 15, "35": 35, "45.4": 45.4}
    return round(sum(count * weights[key] for key, count in counts.items()), 2)


def parse_file(filename, key, label):
    path = SOURCE / filename
    values = openpyxl.load_workbook(path, data_only=True, read_only=True)
    opening_kg, opening_amount, receipts, payments, irfan = parse_supplier(values["SUPPLIER"])
    expenses = parse_cash(values["OUT CASH"])
    supplier_cash_rows = receipts + payments
    expenses = match_yaqoob(supplier_cash_rows, expenses)
    linked = {item["sheet"]: item["name"] for item in parse_customers(path) if item["sheet"]}
    customers = []
    sales = []
    customer_payments = []
    for sheet in values.sheetnames:
        if sheet in SKIP:
            continue
        sheet_sales, sheet_payments, bill_names, opening = parse_ledger(values[sheet])
        if not sheet_sales and not sheet_payments and abs(opening) < 0.5:
            continue
        customer = {
            "sheet": sheet,
            "name": text(linked.get(sheet) or sheet),
            "billNames": bill_names,
            "openingBalance": opening,
        }
        customers.append(customer)
        for sale in sheet_sales:
            sale["sheet"] = sheet
            sale["kg"] = kg_of(sale["counts"])
            sales.append(sale)
        for payment in sheet_payments:
            payment["sheet"] = sheet
            customer_payments.append(payment)
    values.close()
    return {
        "key": key,
        "label": label,
        "openingKg": round(opening_kg, 2),
        "openingAmount": round(opening_amount, 2),
        "receipts": receipts,
        "irfanReceipts": irfan,
        "supplierPayments": payments,
        "customers": customers,
        "sales": sales,
        "customerPayments": customer_payments,
        "expenses": expenses,
    }


def main():
    months = [parse_file(filename, key, label) for filename, key, label in FILES]
    OUT.write_text(json.dumps({"months": months}, indent=2), encoding="utf-8")
    for month in months:
        fill = round(sum(sale["kg"] for sale in month["sales"]), 2)
        print(
            f"{month['label']}: openingKg={month['openingKg']} openingAmount={month['openingAmount']} "
            f"customerOpenings={sum(1 for item in month['customers'] if abs(item.get('openingBalance') or 0) >= 0.5)} "
            f"receipts={len(month['receipts'])} kg={round(sum(item['kg'] for item in month['receipts']), 2)} "
            f"irfan={len(month['irfanReceipts'])} "
            f"supplierPayments={len(month['supplierPayments'])} "
            f"customers={len(month['customers'])} sales={len(month['sales'])} fillKg={fill} "
            f"customerPayments={len(month['customerPayments'])} expenses={len(month['expenses'])} "
            f"expenseAmount={round(sum(item['amount'] for item in month['expenses']), 2)}"
        )


if __name__ == "__main__":
    main()
