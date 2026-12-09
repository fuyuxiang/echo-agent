from __future__ import annotations

from echo_agent.knowledge import KnowledgeIndex


def test_rebuild_reports_files_without_searchable_text(tmp_path):
    docs = tmp_path / "docs"
    docs.mkdir()
    (docs / "guide.md").write_text("# Travel policy\nHotel approvals.", encoding="utf-8")
    (docs / "blank.txt").write_text("\n", encoding="utf-8")
    (docs / "broken.docx").write_text("This file does not contain an Office document.", encoding="utf-8")
    index = KnowledgeIndex(workspace=tmp_path, docs_dir="docs", index_path="idx.json",
                           allowed_extensions=[".md", ".txt", ".docx"])
    result = index.rebuild()
    assert result["documents"] == 3
    assert result["indexed_documents"] == 1
    assert result["unindexed_documents"] == 2
    assert index.status()["documents"] == 1
    assert index.search("hotel")[0].path == "docs/guide.md"
    reopened = KnowledgeIndex(workspace=tmp_path, docs_dir="docs", index_path="idx.json",
                              allowed_extensions=[".md", ".txt", ".docx"])
    assert reopened.status()["unindexed_documents"] == 2
    states = {document["path"]: document["index_state"] for document in reopened.list_documents()}
    assert states["blank.txt"] == "no_searchable_text"
    assert states["broken.docx"] in {"parse_failed", "parser_unavailable"}
    assert states["guide.md"] == "indexed"
    (docs / "blank.txt").write_text("New text", encoding="utf-8")
    assert reopened.list_documents()[0]["index_state"] == "pending"


def test_knowledge_index_searches_with_citations_and_acl(tmp_path) -> None:
    docs = tmp_path / "docs"
    docs.mkdir()
    (docs / "public.md").write_text("# Handbook\n\nEcho Agent supports internal knowledge search.", encoding="utf-8")
    (docs / "private.md").write_text(
        "---\nallowed_users: [alice]\n---\n# Secret\n\nQuarterly revenue plan.",
        encoding="utf-8",
    )
    index = KnowledgeIndex(
        workspace=tmp_path,
        docs_dir="docs",
        index_path="index.json",
        chunk_size=300,
        chunk_overlap=0,
        allowed_extensions=[".md"],
    )
    index.rebuild()

    public = index.search("internal knowledge", user_id="bob")
    private_for_bob = index.search("revenue", user_id="bob")
    private_for_alice = index.search("revenue", user_id="alice")

    assert public[0].citation_id == "K1"
    assert "public.md" in public[0].path
    assert private_for_bob == []
    assert private_for_alice[0].title == "Secret"
    assert "[K1]" in index.format_results(private_for_alice)
