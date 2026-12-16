#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Standard project bins (helper/commands/create_project_bins.py), on a fake media pool.
Run: python3 scripts/test_project_bins.py"""
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
from helper.commands.create_project_bins import DEFAULT_BINS_STRUCTURE, ensure_bins  # noqa: E402


class Folder:
    def __init__(self, name, subs=()):
        self.name, self.subs = name, list(subs)

    def GetName(self):
        return self.name

    def GetSubFolderList(self):
        return self.subs


class Pool:
    def __init__(self, root, refuse=()):
        self.root, self.current, self.refuse = root, root, refuse

    def GetRootFolder(self):
        return self.root

    def GetCurrentFolder(self):
        return self.current

    def SetCurrentFolder(self, f):
        self.current = f
        return True

    def AddSubFolder(self, parent, name):
        if name in self.refuse:
            return None
        f = Folder(name)
        parent.subs.append(f)
        self.current = f                                # as Resolve does
        return f


quiet = lambda _m: None  # noqa: E731
names = lambda f: [x.name for x in f.subs]  # noqa: E731

# empty project: the whole set; a second time: nothing
pool = Pool(Folder("Master"))
out = ensure_bins(pool, DEFAULT_BINS_STRUCTURE, quiet)
assert names(pool.root) == ["FOOTAGE", "AUDIO", "SEQUENCES", "WORK", "MUSIC", "SFX", "GFX", "EXPORT"], names(pool.root)
assert "SEQUENCES / MC" in out["made"] and not out["failed"] and pool.current is pool.root
assert ensure_bins(pool, DEFAULT_BINS_STRUCTURE, quiet) == {"made": [], "failed": []}

# what a Build left before: only the missing ones, nothing doubled, case ignored, current bin kept
mc = Folder("MC")
root = Folder("Master", [Folder("FOOTAGE", [Folder("Session 1")]), Folder("SEQUENCES", [mc]), Folder("MC ORIGINAL"), Folder("Export")])
pool = Pool(root)
pool.current = mc
out = ensure_bins(pool, DEFAULT_BINS_STRUCTURE, quiet)
assert names(root) == ["FOOTAGE", "SEQUENCES", "MC ORIGINAL", "Export", "AUDIO", "WORK", "MUSIC", "SFX", "GFX"], names(root)
assert names(root.subs[1]) == ["MC"] and names(root.subs[0])[0] == "Session 1" and pool.current is mc

# one refused: reported, the rest still made
out = ensure_bins(Pool(Folder("Master"), refuse=("SFX",)), DEFAULT_BINS_STRUCTURE, quiet)
assert out["failed"] == ["SFX"] and "EXPORT" in out["made"]
print("✓ standard bins: missing ones made, existing ones kept, current bin put back, a refusal reported")
