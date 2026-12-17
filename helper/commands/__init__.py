"""Command handler package for Resolve/media workers."""
from .connect import handle_connect
from .context import handle_context
from .add_marker import handle_add_marker
from .start_render import handle_start_render
from .stop_render import handle_stop_render
from .render_status import handle_render_status
from .list_render_jobs import handle_list_render_jobs
from .create_project_bins import handle_create_project_bins
from .lp_base_export import handle_lp_base_export
from .export_preflight import handle_export_preflight
from .shutdown import handle_shutdown
from .spellcheck import handle_spellcheck
from .update_text import handle_update_text
from .goto import handle_goto
from .mark_range import handle_mark_range
from .sync_comment_markers import handle_sync_comment_markers
from .list_timelines import handle_list_timelines
from .flag_timelines import handle_flag_timelines
from .focus_comment import handle_focus_comment
from .delete_comment_marker import handle_delete_comment_marker
from .list_render_presets import handle_list_render_presets
from .list_media_bins import handle_list_media_bins
from .list_bin_sequences import handle_list_bin_sequences
from .open_sequence import handle_open_sequence
from .slate_span_report import handle_slate_span_report
from .import_media import handle_import_media
from .import_graphics import handle_import_graphics
from .create_multicam import handle_create_multicam, handle_create_multicam_timelines
from .project_status import handle_project_status_refresh, handle_project_status_get
from .cut_through import handle_ct_list_multicams, handle_ct_run_step, handle_ct_read_timeline, handle_ct_mark_in_out, handle_ct_marker_spans, handle_ct_set_markers, handle_ct_render_audio
from .ct_marker_visibility import handle_ct_marker_visibility


RESOLVE_HANDLERS = {
    "context": handle_context,
    "add_marker": handle_add_marker,
    "start_render": handle_start_render,
    "stop_render": handle_stop_render,
    "render_status": handle_render_status,
    "list_render_jobs": handle_list_render_jobs,
    "create_project_bins": handle_create_project_bins,
    "lp_base_export": handle_lp_base_export,
    "export_preflight": handle_export_preflight,
    "shutdown": handle_shutdown,
    "connect": handle_connect,
    "spellcheck": handle_spellcheck,
    "update_text": handle_update_text,
    "goto": handle_goto,
    "mark_range": handle_mark_range,
    "sync_comment_markers": handle_sync_comment_markers,
    "list_timelines": handle_list_timelines,
    "flag_timelines": handle_flag_timelines,
    "focus_comment": handle_focus_comment,
    "delete_comment_marker": handle_delete_comment_marker,
    "list_render_presets": handle_list_render_presets,
    "list_media_bins": handle_list_media_bins,
    "list_bin_sequences": handle_list_bin_sequences,
    "open_sequence": handle_open_sequence,
    "slate_span_report": handle_slate_span_report,
    "import_media": handle_import_media,
    "import_graphics": handle_import_graphics,
    "create_multicam": handle_create_multicam,
    "create_multicam_timelines": handle_create_multicam_timelines,
    # Cut-through (beta), 2026-11-05: runs the cut_through/ pipeline steps in the worker.
    "ct_list_multicams": handle_ct_list_multicams,
    "ct_run_step": handle_ct_run_step,
    "ct_mark_in_out": handle_ct_mark_in_out,
    "ct_marker_spans": handle_ct_marker_spans,
    "ct_read_timeline": handle_ct_read_timeline,
    "ct_set_markers": handle_ct_set_markers,
    "ct_marker_visibility": handle_ct_marker_visibility,
    "ct_render_audio": handle_ct_render_audio,
    # /editing project rings (2026-11-21): background read, see helper/project_status.py
    "project_status_refresh": handle_project_status_refresh,
    "project_status_get": handle_project_status_get,
}

# Reserved for future media worker commands (audit mode, etc.)
MEDIA_HANDLERS = {}

# Backwards compatibility for older entrypoint.
HANDLERS = {**RESOLVE_HANDLERS, **MEDIA_HANDLERS}
