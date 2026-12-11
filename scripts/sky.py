"""事件目標與太陽在一整晚各時刻的方位、仰角（astropy，內建星曆，不需下載）。"""
from __future__ import annotations

import warnings
from datetime import datetime, timedelta, timezone

import numpy as np
from astropy import units as u
from astropy.coordinates import AltAz, EarthLocation, SkyCoord, get_body, get_sun, FK5
from astropy.time import Time
from astropy.utils import iers

iers.conf.auto_download = False  # 不連網下載地球自轉參數；精度對觀星用途足夠
iers.conf.auto_max_age = None
warnings.filterwarnings("ignore", module="astropy")
warnings.filterwarnings("ignore", message=".*ERFA.*")

TW = timezone(timedelta(hours=8))
NIGHT_START, NIGHT_END = 17, 7  # 台灣時間 17 時到隔天 07 時（與原始資料保存範圍一致）


def night_hours(time_iso: str, offset: int = 0) -> list[datetime]:
    """事件所在那一晚（offset 晚之後；負數為之前）的整點（UTC）。事件在中午前就算前一晚。"""
    t = datetime.fromisoformat(time_iso.replace("Z", "+00:00")).astimezone(TW)
    day = (t.date() if t.hour >= 12 else t.date() - timedelta(days=1)) + timedelta(days=offset)
    start = datetime(day.year, day.month, day.day, NIGHT_START, tzinfo=TW)
    n = 24 - NIGHT_START + NIGHT_END
    return [(start + timedelta(hours=i)).astimezone(timezone.utc) for i in range(n + 1)]


def _coord(target: dict, times: Time):
    kind = target.get("type")
    if kind == "planet":
        return get_body(target["body"], times)
    if kind in ("radec", "horizons"):
        ra, dec = float(target["ra"]) * 15, float(target["dec"])
        if target.get("epoch") == "date":
            return SkyCoord(ra=ra * u.deg, dec=dec * u.deg, frame=FK5(equinox=times[0]))
        return SkyCoord(ra=ra * u.deg, dec=dec * u.deg, frame="icrs")
    return None


def positions(target: dict, site: dict, utc: list[datetime], fixed: tuple[float, float] | None = None):
    """回傳 (目標 [(az, el)], 太陽仰角 [deg])。固定方位（altaz）或不認得的目標用 fixed。"""
    loc = EarthLocation(lat=site["lat"] * u.deg, lon=site["lon"] * u.deg, height=(site.get("elev") or 0) * u.m)
    times = Time(utc)
    frame = AltAz(obstime=times, location=loc)
    sun = get_sun(times).transform_to(frame).alt.deg
    c = _coord(target or {}, times)
    if c is None:
        if fixed is None:
            return None, list(sun)
        return [fixed] * len(utc), list(sun)
    aa = c.transform_to(frame)
    return list(zip(np.asarray(aa.az.deg).tolist(), np.asarray(aa.alt.deg).tolist())), list(sun)
