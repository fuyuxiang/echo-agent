"""Recipient forms shared by channel adapters and their delivery callers."""

WHATSAPP_GROUP_PREFIX = "group:"


def whatsapp_target(chat_id: str) -> tuple[str, bool]:
    """Keep individual IDs as-is and unwrap an explicitly addressed group."""
    if chat_id.startswith(WHATSAPP_GROUP_PREFIX):
        return chat_id.removeprefix(WHATSAPP_GROUP_PREFIX).strip(), True
    return chat_id, False
