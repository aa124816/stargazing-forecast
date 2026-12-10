"""列出 WeatherNext 3 表格的結構（不執行查詢、不花費），用來確認欄位名稱。

用法：
    set WN_TABLE=star-observation.weathernext_3.weathernext_3_0_0_0p1deg
    python scripts/inspect_schema.py            # 只列出雲量相關與 fetch_forecast.py 用到的欄位
    python scripts/inspect_schema.py --all      # 列出全部欄位
"""

import os
import sys

from google.cloud import bigquery

sys.path.insert(0, os.path.dirname(__file__))
from fetch_forecast import FIELDS  # noqa: E402


def walk(fields, prefix=""):
    for f in fields:
        name = f"{prefix}{f.name}"
        yield name, f
        if f.field_type in ("RECORD", "STRUCT"):
            yield from walk(f.fields, name + ".")


def main():
    table_id = os.environ.get("WN_TABLE")
    if not table_id:
        raise SystemExit("請設定環境變數 WN_TABLE")
    client = bigquery.Client(project=os.environ.get("GCP_PROJECT") or None)
    table = client.get_table(table_id)
    show_all = "--all" in sys.argv

    print(f"表格：{table.full_table_id}")
    print(f"分區：{table.time_partitioning}  叢集：{table.clustering_fields}\n")
    names = set()
    for name, f in walk(table.schema):
        names.add(name)
        if show_all or "cloud" in name or "." not in name:
            print(f"  {name:55s} {f.field_type:10s} {f.mode}")

    print("\n檢查 fetch_forecast.py 需要的欄位：")
    ok = True
    for key, (src, _) in FIELDS.items():
        found = f"forecast.{src}" in names
        ok &= found
        print(f"  {'OK ' if found else '缺少'} forecast.{src}  ->  {key}")
    for need in ("init_time", "geography", "forecast.hours"):
        found = need in names
        ok &= found
        print(f"  {'OK ' if found else '缺少'} {need}")
    if not ok:
        print("\n有欄位對不上，請修改 scripts/fetch_forecast.py 裡的 FIELDS。")
        sys.exit(1)
    print("\n全部欄位都找到了。")


if __name__ == "__main__":
    main()
