"""Python client for the Archway CRM API."""

from .client import (
    ArchwayCrmClient,
    ArchwayCrmError,
    ArchwayPaginationError,
    ArchwayPaginationLimitError,
    __version__,
)
from .platform import PlatformMixin
from .wave12 import (
    MigrationContentFidelitySummary,
    MigrationReconciliationReport,
    MigrationV2JobOptions,
    MigrationV2ReconciliationItemRow,
)

__all__ = [
    "ArchwayCrmClient",
    "ArchwayCrmError",
    "ArchwayPaginationError",
    "ArchwayPaginationLimitError",
    "MigrationContentFidelitySummary",
    "MigrationReconciliationReport",
    "MigrationV2JobOptions",
    "MigrationV2ReconciliationItemRow",
    "PlatformMixin",
    "__version__",
]
