from __future__ import annotations

import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from maestro_engine import pipeline, server, show_plans
from maestro_engine.models import ProjectMap
from maestro_engine.show_plans import (
    PartialTrackMixOverride,
    ShowDividerItem,
    ShowPlan,
    ShowSongItem,
    ShowTrackMixDefaults,
    migrate_show_plan,
)


def test_show_plan_crud_duplicate_and_solo_stripping(tmp_path: Path, monkeypatch):
    shows_dir = tmp_path / "shows"
    projects_dir = tmp_path / "projects"
    monkeypatch.setattr(server, "SHOWS_BASE_DIR", shows_dir)
    monkeypatch.setattr(server, "PROJECTS_BASE_DIR", projects_dir)

    client = TestClient(server.app)

    # Create a show plan with duplicate song entries, divider, and transient solo field injected in JSON
    payload = {
        "name": "Sábado · Bar Central",
        "master_volume": 0.95,
        "default_mix": {
            "vocals": {"volume": 0.85, "pan": 1.0, "muted": True, "solo": True},
            "click": {"volume": 0.9, "pan": -1.0, "muted": False},
        },
        "items": [
            {
                "id": "item_a",
                "type": "song",
                "project_id": "vs_song1",
                "cached_title": "Então Foge",
                "key": "G",
                "notes": "Entrada no violão",
                "mix_overrides": {"piano": {"volume": 1.1, "solo": True}},
            },
            {
                "id": "item_div",
                "type": "divider",
                "divider_kind": "break",
                "label": "Pausa / Fala",
                "notes": "2 minutos",
            },
            {
                "id": "item_b",
                "type": "song",
                "project_id": "vs_song1",
                "cached_title": "Então Foge (Bis)",
                "key": "A",
                "notes": "Meio tom acima",
                "mix_overrides": {"vocals": {"muted": False}},
            },
        ],
    }

    r_create = client.post("/api/shows", json=payload)
    assert r_create.status_code == 201, r_create.text
    created = r_create.json()
    show_id = created["show_id"]
    assert created["schema_version"] == 1
    assert "solo" not in created["default_mix"]["vocals"]
    assert "solo" not in created["items"][0]["mix_overrides"]["piano"]

    # List returns created show
    r_list = client.get("/api/shows")
    assert r_list.status_code == 200
    assert [s["show_id"] for s in r_list.json()] == [show_id]

    # Duplicate generates fresh show_id and fresh item IDs
    r_dup = client.post(f"/api/shows/{show_id}/duplicate")
    assert r_dup.status_code == 201
    dup = r_dup.json()
    assert dup["show_id"] != show_id
    assert dup["name"].endswith("(Cópia)")
    orig_item_ids = {i["id"] for i in created["items"]}
    dup_item_ids = {i["id"] for i in dup["items"]}
    assert orig_item_ids.isdisjoint(dup_item_ids)

    # Update name & notes
    created["name"] = "Domingo · Teatro"
    r_upd = client.put(f"/api/shows/{show_id}", json=created)
    assert r_upd.status_code == 200
    assert r_upd.json()["name"] == "Domingo · Teatro"

    # Delete copy
    r_del = client.delete(f"/api/shows/{dup['show_id']}")
    assert r_del.status_code == 200
    assert r_del.json()["deleted"] is True
    assert client.get(f"/api/shows/{dup['show_id']}").status_code == 404


def test_show_plan_isolation_from_projects_and_orphan_survival(tmp_path: Path, monkeypatch):
    projects_dir = tmp_path / "projects"
    shows_dir = tmp_path / "shows"
    monkeypatch.setattr(server, "PROJECTS_BASE_DIR", projects_dir)
    monkeypatch.setattr(server, "SHOWS_BASE_DIR", shows_dir)

    proj = ProjectMap(
        project_id="vs_del",
        title="Música Temporária",
        source_filename="s.wav",
        created_at="2026-12-27T00:00:00Z",
    )
    pipeline.save_project_map(proj, base_dir=projects_dir)

    plan = ShowPlan(
        name="Show Teste",
        default_mix={"click": ShowTrackMixDefaults(volume=0.9, pan=-1.0, muted=False)},
        items=[
            ShowSongItem(project_id="vs_del", cached_title="Música Temporária", key="D", mix_overrides={"piano": PartialTrackMixOverride(volume=1.0)}),
            ShowDividerItem(divider_kind="section", label="Bloco 2"),
        ],
    )
    show_plans.save_show_plan(plan, shows_dir)

    # list_projects must NOT see shows dir
    assert [p.project_id for p in pipeline.list_projects(base_dir=projects_dir)] == ["vs_del"]

    # Deleting project must NOT delete or break Show Plan
    client = TestClient(server.app)
    assert client.delete("/api/projects/vs_del").status_code == 200
    loaded = show_plans.load_show_plan(plan.show_id, shows_dir)
    assert len(loaded.items) == 2
    assert loaded.items[0].project_id == "vs_del"
    assert loaded.items[0].cached_title == "Música Temporária"


def test_show_id_path_traversal_rejected(tmp_path: Path, monkeypatch):
    monkeypatch.setattr(server, "SHOWS_BASE_DIR", tmp_path / "shows")
    with pytest.raises(ValueError):
        show_plans.validate_show_id("../evil")
    with pytest.raises(ValueError):
        show_plans.validate_show_id("foo/bar")
    client = TestClient(server.app)
    assert client.get("/api/shows/bad..id").status_code == 400


def test_migrate_show_plan_idempotent():
    raw = {
        "show_id": "show_abc",
        "name": "Legado",
        "default_mix": {"drums": {"muted": True, "solo": True, "volume": 0.7}},
        "items": [],
    }
    m1 = migrate_show_plan(raw)
    m2 = migrate_show_plan(m1)
    assert m1 == m2
    assert m1["schema_version"] == 1
    assert "solo" not in m1["default_mix"]["drums"]


def test_show_plan_preserves_simple_vs_music_track():
    raw = {
        "show_id": "show_simple_vs",
        "name": "Show Simples",
        "default_mix": {
            "music": {"volume": 0.88, "pan": 0.0, "muted": False, "solo": True},
        },
        "items": [
            {
                "id": "item_1",
                "type": "song",
                "project_id": "vs_simple",
                "mix_overrides": {
                    "music": {"volume": 0.72, "solo": True},
                },
            }
        ],
    }
    migrated = migrate_show_plan(raw)
    assert "music" in migrated["default_mix"]
    assert migrated["default_mix"]["music"] == {"volume": 0.88, "pan": 0.0, "muted": False}
    assert migrated["items"][0]["mix_overrides"]["music"] == {"volume": 0.72}
    assert migrated["master_chain"] is None
    assert migrated["stage_output_mode"] == "stereo"


def test_duplicate_show_preserves_master_chain_and_stage_output_mode(tmp_path: Path):
    from maestro_engine.dsp_models import MasterChainSettings

    shows_dir = tmp_path / "shows"
    orig = ShowPlan(
        name="Turnê 2026",
        target_lufs=-14.0,
        stage_output_mode="split_lr_guides_left",
        master_chain=MasterChainSettings(enabled=True, mb_enabled=True, limiter_ceiling_dbtp=-1.2, max_boost_db=7.5),
        items=[ShowSongItem(project_id="vs_1", cached_title="Faixa 1")],
    )
    show_plans.save_show_plan(orig, shows_dir)
    dup = show_plans.duplicate_show_plan(orig.show_id, shows_dir)
    assert dup.show_id != orig.show_id
    assert dup.items[0].id != orig.items[0].id
    assert dup.stage_output_mode == "split_lr_guides_left"
    assert dup.master_chain is not None
    assert dup.master_chain.enabled is True
    assert dup.master_chain.mb_enabled is True
    assert dup.master_chain.limiter_ceiling_dbtp == pytest.approx(-1.2)
    assert dup.master_chain.max_boost_db == pytest.approx(7.5)


def test_show_plan_mono_persists_on_musical_tracks_and_strips_on_guides(tmp_path: Path):
    raw = {
        "name": "Show Mono",
        "default_mix": {
            "click": {"volume": 0.9, "pan": 0.0, "muted": False, "mono": True, "solo": True},
            "drums": {"volume": 0.85, "pan": 0.0, "muted": False, "mono": True, "solo": True},
        },
        "items": [
            {
                "id": "s1",
                "type": "song",
                "project_id": "vs_1",
                "cached_title": "Faixa 1",
                "mix_overrides": {
                    "click": {"mono": True},
                    "guitar": {"mono": True, "solo": True},
                },
            }
        ],
    }
    migrated = migrate_show_plan(raw)
    assert "mono" not in migrated["default_mix"]["click"]
    assert "solo" not in migrated["default_mix"]["click"]
    assert migrated["default_mix"]["drums"]["mono"] is True
    assert "solo" not in migrated["default_mix"]["drums"]
    assert "click" not in migrated["items"][0]["mix_overrides"]
    assert migrated["items"][0]["mix_overrides"]["guitar"] == {"mono": True}

    plan = ShowPlan.model_validate(migrated)
    show_plans.save_show_plan(plan, tmp_path)
    loaded = show_plans.load_show_plan(plan.show_id, tmp_path)
    assert loaded.default_mix["drums"].mono is True
    assert loaded.default_mix["click"].mono is False
    assert loaded.items[0].mix_overrides["guitar"].mono is True


def test_post_shows_returns_409_on_id_collision(tmp_path: Path, monkeypatch):
    from fastapi.testclient import TestClient
    import maestro_engine.server as server_mod

    monkeypatch.setattr(server_mod, "SHOWS_BASE_DIR", tmp_path / "shows")
    client = TestClient(server_mod.app)
    payload = {"show_id": "show_dup_check", "name": "Show Original"}
    r1 = client.post("/api/shows", json=payload)
    assert r1.status_code == 201
    r2 = client.post("/api/shows", json={"show_id": "show_dup_check", "name": "Show Sobrescrito"})
    assert r2.status_code == 409
    assert client.get("/api/shows/show_dup_check").json()["name"] == "Show Original"
