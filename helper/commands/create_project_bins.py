from typing import Any, Callable, Dict, List, Optional

from . import ct_common
from .import_media import BIN_PATH_SEPARATOR, _folder_name, _subfolders


DEFAULT_BINS_STRUCTURE = {
    "FOOTAGE": ["BROLL", "ATEM", "4K"],
    "AUDIO": [],
    "SEQUENCES": ["MC"],
    "WORK": [],
    "MUSIC": [],
    "SFX": [],
    "GFX": [],
    "EXPORT": [],
}


def _normalize_bins_structure(raw: Any) -> Dict[str, Any]:
    if not isinstance(raw, dict):
        return DEFAULT_BINS_STRUCTURE

    normalized: Dict[str, Any] = {}
    for main_bin, sub_bins in raw.items():
        if not isinstance(main_bin, str):
            continue
        if not isinstance(sub_bins, list):
            normalized[main_bin] = []
            continue
        normalized[main_bin] = [name for name in sub_bins if isinstance(name, str)]

    return normalized or DEFAULT_BINS_STRUCTURE


def _find(parent: Any, name: str) -> Optional[Any]:
    """The bin of that name in `parent`, whatever its case ("Export" counts as EXPORT)."""
    for sub in _subfolders(parent):
        if str(_folder_name(sub) or "").strip().lower() == name.lower():
            return sub
    return None


def ensure_bins(media_pool: Any, bins_structure: Dict[str, Any], log: Callable[[str], None]) -> Dict[str, List[str]]:
    """Make the bins that aren't there yet; the ones that are stay as they are. The current bin is
    put back afterwards (AddSubFolder moves it)."""
    made: List[str] = []
    failed: List[str] = []
    current = media_pool.GetCurrentFolder()

    def ensure(parent: Any, name: str, path: str) -> Optional[Any]:
        found = _find(parent, name)
        if found:
            return found
        folder = media_pool.AddSubFolder(parent, name)
        (made if folder else failed).append(path)
        log(f"✅ Created bin: {path}" if folder else f"❌ Failed to create bin: {path}")
        return folder

    root = ct_common.load().bins_home(media_pool.GetRootFolder())   # the bins may have been moved into another one
    for main_bin, sub_bins in bins_structure.items():
        main_folder = ensure(root, main_bin, main_bin)
        if main_folder:
            for sub_bin in sub_bins:
                ensure(main_folder, sub_bin, BIN_PATH_SEPARATOR.join([main_bin, sub_bin]))
    if (made or failed) and current:
        media_pool.SetCurrentFolder(current)
    return {"made": made, "failed": failed}


def handle_create_project_bins(payload: Dict[str, Any]) -> Dict[str, Any]:
    """The standard project bins: makes the missing ones. Run by New project bins and by every
    cut-through Build."""
    from .. import resolve_helper as rh

    if not rh.project:
        raise RuntimeError("No active project")

    out = ensure_bins(rh.project.GetMediaPool(), _normalize_bins_structure(payload.get("bins_structure")), rh.log)
    rh.log("✔️ Project bins checked.")
    return {"result": True, **out}
