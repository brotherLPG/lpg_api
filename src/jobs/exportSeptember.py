"""Read the September 2026 workbook into cleaned JSON."""
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import exportMonths as books

books.SKIP = set(books.SKIP) | {"1"}
OUT = Path(__file__).resolve().parents[2] / "excelDataBackup" / "_september.json"


def fix_date(value):
    raw = value or ""
    if len(raw) < 10 or raw[4] != "-":
        return raw
    year, month, day = raw[:10].split("-")
    if year != "2026":
        return f"2026-{month}-{day}"
    return raw[:10]


def carry_supplier(receipts, payments):
    last = "2026-09-01"
    for row in sorted(receipts + payments, key=lambda item: item["row"]):
        row["date"] = fix_date(row.get("date"))
        if row["date"]:
            last = row["date"]
        else:
            row["date"] = last


def main():
    month = books.parse_file("7  9  2026.xlsx", "202609", "September 2026")
    carry_supplier(month["receipts"], month["supplierPayments"])
    for sale in month["sales"]:
        sale["date"] = fix_date(sale.get("date"))
        sale["fill"] = sale["sheet"].strip().upper() != "ILYAS"
    for payment in month["customerPayments"]:
        payment["date"] = fix_date(payment.get("date"))
    month["expenses"] = [
        item for item in month["expenses"] if item["book"] in {"plant", "pocket", "yaqoob"}
    ]
    for expense in month["expenses"]:
        expense["date"] = fix_date(expense.get("date"))
    OUT.write_text(json.dumps(month, indent=2), encoding="utf-8")
    fill = round(sum(sale["kg"] for sale in month["sales"] if sale["fill"]), 2)
    ilyas = round(sum(sale["kg"] for sale in month["sales"] if not sale["fill"]), 2)
    print(
        f"September 2026: receipts={len(month['receipts'])} "
        f"kg={round(sum(item['kg'] for item in month['receipts']), 2)} "
        f"price={round(sum(item['price'] for item in month['receipts']), 2)} "
        f"supplierPayments={len(month['supplierPayments'])} "
        f"customers={len(month['customers'])} sales={len(month['sales'])} "
        f"fillKg={fill} ilyasKg={ilyas} "
        f"expenses={len(month['expenses'])} "
        f"expenseAmount={round(sum(item['amount'] for item in month['expenses']), 2)}"
    )


if __name__ == "__main__":
    main()
