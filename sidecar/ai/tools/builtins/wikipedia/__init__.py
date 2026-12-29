"""Offline Wikipedia built-in tools (roadmap row 288).

Two read-only tools behind ``tools_wikipedia_enabled``: ``wiki_search`` and
``wiki_read``, talking over loopback HTTP to the Electron-managed
``kiwix-serve`` process.
"""

from sidecar.ai.tools.builtins.wikipedia.client import (
    WikipediaSettings,
    configure_wikipedia_tools,
    get_wikipedia_settings,
)
from sidecar.ai.tools.builtins.wikipedia.handlers import (
    wiki_read_tool,
    wiki_search_tool,
)

__all__ = [
    "WikipediaSettings",
    "configure_wikipedia_tools",
    "get_wikipedia_settings",
    "wiki_read_tool",
    "wiki_search_tool",
]
