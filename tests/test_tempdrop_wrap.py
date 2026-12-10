"""TEMP DROP 62626 remarks wrap at a fixed width, often inside a token. recon_api must still read
WL150, MBL and REL/SPG (before 2026-12-09 it read none of them from such messages, and dropped
the sonde when the break fell in REL/SPG).

Run: python3 tests/test_tempdrop_wrap.py"""
import os
import sys
from datetime import datetime, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
from recon_api import _parse_tempdrop_bulletin  # noqa: E402

FDT = datetime(2026, 10, 9, 17, 55, tzinfo=timezone.utc)

# Real bulletins: REPNT3-KNHC.202610091755 (OB 06) and .202610091745 (OB 05), NHC recon archive.
OB06 = """UZNT13 KNHC 091755
XXAA  59188 99284 70868 08186 99969 25804 10087 00781 ///// /////
92408 23200 11631 85146 20000 14629 70812 ///// 88999 77999
31313 09608 81732
61616 AF301 1409A ISAIAS             OB 06
62626 EYEWALL 090 MBL WND 11118 AEV 40100 DLM WND 15117 968707 WL
150 10100 078 REL 2841N08684W 173245 SPG 2854N08692W 173715 =
XXBB  59188 99284 70868 08186 00969 25804 11850 20000 22814 18000
33795 19633 44722 14411
21212 00969 10087 11968 10087 22967 10594 33966 10097 44957 10599
55952 11121 66948 10619 77944 11627 88938 11633 99926 11632 11921
12117 22917 12110 33911 12119 44903 12615 55896 12633 66891 13125
77888 13134 88883 13637 99880 13636 11874 13628 22865 14633 33850
14629 44707 18631
31313 09608 81732
61616 AF301 1409A ISAIAS             OB 06
62626 EYEWALL 090 MBL WND 11118 AEV 40100 DLM WND 15117 968707 WL
150 10100 078 REL 2841N08684W 173245 SPG 2854N08692W 173715 =
"""
OB05 = """UZNT13 KNHC 091745
XXAA  59178 99283 70872 08187 99961 27811 26015 00852 ///// /////
92343 26008 24015 85088 23223 27006 70785 ///// 88999 77999
31313 09608 81727
61616 AF301 1409A ISAIAS             OB 05
62626 CENTER MBL WND 25016 AEV 40100 DLM WND 27006 961709 WL150 2
5517 081 REL 2834N08719W 172800 SPG 2834N08718W 173137 =
"""


def _one(text, fdt=FDT):
    out = _parse_tempdrop_bulletin(text, fdt)
    assert len(out) == 1, out
    return out[0]


def main():
    d = _one(OB06)
    assert (d["sfc_dir"], d["sfc_wind_kt"]) == (100, 100), d                # "WL\n150 10100"
    assert (d["mbl_dir"], d["mbl_wind_kt"]) == (110, 118), d
    assert d["t"] == "2026-10-09T17:32:45Z" and (d["lat"], d["lon"]) == (28.41, -86.84)
    assert (d["splash_lat"], d["splash_lon"]) == (28.54, -86.92)
    assert d["tail"] == "AF301" and d["ob"] == "06"
    assert d["profile"]["mandatory"][0]["wspd"] == 87                       # coded sections untouched

    d = _one(OB05, datetime(2026, 10, 9, 17, 45, tzinfo=timezone.utc))
    assert (d["sfc_dir"], d["sfc_wind_kt"]) == (255, 17), d                 # "WL150 2\n5517"
    assert d["mbl_wind_kt"] == 16

    # break inside REL, and a break on a space whose space the archive dropped
    t = OB05.replace("REL 2834N08719W 172800 SPG", "REL 2834N08\n719W 172800\nSPG")
    d = _one(t, datetime(2026, 10, 9, 17, 45, tzinfo=timezone.utc))
    assert (d["lat"], d["lon"], d["t"]) == (28.34, -87.19, "2026-10-09T17:28:00Z") and d["splash_lat"] == 28.34
    t = OB06.replace("WL\n150 10100", "WL150\n10100").replace("MBL WND 11118", "MBL WND\n11118")
    d = _one(t)
    assert d["sfc_wind_kt"] == 100 and d["mbl_wind_kt"] == 118

    # an unwrapped message reads as before
    t = OB06.replace("WL\n150 10100 078 REL", "WL150 10100 078\nREL")
    assert _one(t)["sfc_wind_kt"] == 100
    print("test_tempdrop_wrap: ok")


if __name__ == "__main__":
    main()
