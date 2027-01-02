from __future__ import annotations

import base64
import hashlib
import json
import logging
import os
import secrets
import threading
import time
import urllib.parse
import uuid
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional

import httpx

logger = logging.getLogger(__name__)

GOOGLE_OAUTH_SCOPES = (
    "https://www.googleapis.com/auth/drive.file",
    "https://www.googleapis.com/auth/userinfo.email",
)
GOOGLE_AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth"
GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token"
GOOGLE_USERINFO_ENDPOINT = "https://www.googleapis.com/oauth2/v3/userinfo"
GOOGLE_REVOKE_ENDPOINT = "https://oauth2.googleapis.com/revoke"
KEYRING_SERVICE_NAME = "MaestroVS.GoogleDrive"
KEYRING_ACCOUNT_NAME = "refresh_token"
STATE_TTL_SEC = 300.0


class GoogleAuthError(RuntimeError):
    """Base error for Google OAuth failures."""


class GoogleReauthRequiredError(GoogleAuthError):
    """Raised when the refresh token is revoked/expired (invalid_grant)."""


@dataclass
class CloudState:
    client_instance_id: str = field(default_factory=lambda: uuid.uuid4().hex)
    email: Optional[str] = None
    root_folder_id: Optional[str] = None
    meta_file_id: Optional[str] = None
    heartbeat_file_id: Optional[str] = None
    queue_folder_id: Optional[str] = None
    cache_folder_id: Optional[str] = None
    slots: List[Dict[str, str]] = field(default_factory=list)
    cache_file_ids: Dict[str, str] = field(default_factory=dict)
    reauth_required: bool = False

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)

    @classmethod
    def from_dict(cls, raw: Dict[str, Any]) -> "CloudState":
        return cls(
            client_instance_id=str(raw.get("client_instance_id") or uuid.uuid4().hex),
            email=raw.get("email"),
            root_folder_id=raw.get("root_folder_id"),
            meta_file_id=raw.get("meta_file_id"),
            heartbeat_file_id=raw.get("heartbeat_file_id"),
            queue_folder_id=raw.get("queue_folder_id"),
            cache_folder_id=raw.get("cache_folder_id"),
            slots=list(raw.get("slots") or []),
            cache_file_ids=dict(raw.get("cache_file_ids") or {}),
            reauth_required=bool(raw.get("reauth_required", False)),
        )


def _atomic_write_json(path: Path, payload: Dict[str, Any], *, chmod_0600: bool = False) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{uuid.uuid4().hex[:8]}.tmp")
    data = json.dumps(payload, indent=2, sort_keys=True).encode("utf-8")
    try:
        fd = os.open(str(tmp), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600 if chmod_0600 else 0o644)
        try:
            os.write(fd, data)
        finally:
            os.close(fd)
        if chmod_0600 and os.name == "posix":
            try:
                os.chmod(tmp, 0o600)
            except OSError:
                pass
        os.replace(tmp, path)
    finally:
        if tmp.exists():
            try:
                tmp.unlink()
            except OSError:
                pass


def _is_usable_keyring(mod: Any) -> bool:
    if mod is None:
        return False
    try:
        backend = mod.get_keyring()
    except Exception:
        return False
    cls_name = type(backend).__name__.lower()
    if "fail" in cls_name or "null" in cls_name:
        return False
    return True


class TokenStore:
    """Stores the Google refresh token in OS keychain, falling back to 0600 file on headless Linux."""

    def __init__(self, state_dir: Path, keyring_module: Optional[Any] = None) -> None:
        self.state_dir = state_dir
        self.fallback_path = state_dir / "cloud_token.json"
        self.headless_token_warning = False
        if keyring_module is None:
            try:
                import keyring  # type: ignore

                keyring_module = keyring
            except Exception:
                keyring_module = None
        self._keyring = keyring_module if _is_usable_keyring(keyring_module) else None

    def get_refresh_token(self) -> Optional[str]:
        if self._keyring is not None:
            try:
                val = self._keyring.get_password(KEYRING_SERVICE_NAME, KEYRING_ACCOUNT_NAME)
                if val:
                    self.headless_token_warning = False
                    return str(val)
            except Exception as exc:
                logger.debug("keyring read failed, checking fallback file: %s", exc)

        if self.fallback_path.is_file():
            try:
                raw = json.loads(self.fallback_path.read_text(encoding="utf-8"))
                tok = raw.get("refresh_token")
                if tok:
                    self.headless_token_warning = True
                    return str(tok)
            except Exception as exc:
                logger.warning("Failed reading fallback token file: %s", exc)
        return None

    def set_refresh_token(self, token: str) -> None:
        if self._keyring is not None:
            try:
                self._keyring.set_password(KEYRING_SERVICE_NAME, KEYRING_ACCOUNT_NAME, token)
                self.headless_token_warning = False
                if self.fallback_path.exists():
                    try:
                        self.fallback_path.unlink()
                    except OSError:
                        pass
                return
            except Exception as exc:
                logger.warning("keyring unavailable, falling back to 0600 file storage: %s", exc)

        self.headless_token_warning = True
        logger.warning(
            "OS keyring unavailable; storing Google refresh token in owner-only (0600) file: %s",
            self.fallback_path,
        )
        _atomic_write_json(self.fallback_path, {"refresh_token": token}, chmod_0600=True)

    def delete_refresh_token(self) -> None:
        if self._keyring is not None:
            try:
                self._keyring.delete_password(KEYRING_SERVICE_NAME, KEYRING_ACCOUNT_NAME)
            except Exception:
                pass
        if self.fallback_path.exists():
            try:
                self.fallback_path.unlink()
            except OSError:
                pass
        self.headless_token_warning = False


def _generate_pkce_pair() -> tuple[str, str]:
    verifier = secrets.token_urlsafe(48)
    digest = hashlib.sha256(verifier.encode("ascii")).digest()
    challenge = base64.urlsafe_b64encode(digest).rstrip(b"=").decode("ascii")
    return verifier, challenge


@dataclass
class _PendingAuthFlow:
    state: str
    code_verifier: str
    redirect_uri: str
    expires_mono: float


def _load_oauth_client_json(state_dir: Path) -> tuple[str, str]:
    """Load Desktop OAuth client_id/client_secret from ~/.maestro_vs JSON drop-in files."""
    candidates: List[Path] = []
    preferred = state_dir / "google_oauth_client.json"
    if preferred.is_file():
        candidates.append(preferred)
    if state_dir.is_dir():
        dropped = sorted(
            (p for p in state_dir.glob("client_secret_*.json") if p.is_file()),
            key=lambda p: p.stat().st_mtime,
            reverse=True,
        )
        candidates.extend(dropped)

    for path in candidates:
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
        except Exception as exc:
            logger.debug("Ignoring unreadable OAuth client JSON %s: %s", path, exc)
            continue
        if not isinstance(raw, dict):
            continue
        section = raw.get("installed") or raw.get("web") or raw
        if not isinstance(section, dict):
            continue
        cid = str(section.get("client_id") or "").strip()
        csec = str(section.get("client_secret") or "").strip()
        if cid and csec:
            return cid, csec
    return "", ""


class GoogleAuthService:
    """RFC 8252 PKCE OAuth2 loopback flow scoped strictly to drive.file + userinfo.email."""

    def __init__(
        self,
        *,
        state_dir: Optional[Path] = None,
        client_id: Optional[str] = None,
        client_secret: Optional[str] = None,
        http_client: Optional[httpx.Client] = None,
        token_store: Optional[TokenStore] = None,
        monotonic_fn: Callable[[], float] = time.monotonic,
    ) -> None:
        self.state_dir = state_dir or (Path.home() / ".maestro_vs")
        self.state_path = self.state_dir / "cloud_state.json"
        self._explicit_client_id = client_id
        self._explicit_client_secret = client_secret
        self._http_client = http_client
        self._token_store = token_store or TokenStore(self.state_dir)
        self._monotonic = monotonic_fn
        self._state_lock = threading.RLock()
        self._refresh_lock = threading.Lock()
        self._pending_flow: Optional[_PendingAuthFlow] = None
        self._access_token: Optional[str] = None
        self._access_token_expires_mono: float = 0.0
        self._state: Optional[CloudState] = None

    @property
    def client_id(self) -> str:
        if self._explicit_client_id is not None:
            return self._explicit_client_id
        env_val = os.environ.get("MAESTRO_GOOGLE_CLIENT_ID", "").strip()
        if env_val:
            return env_val
        cid, _ = _load_oauth_client_json(self.state_dir)
        return cid

    @property
    def client_secret(self) -> str:
        if self._explicit_client_secret is not None:
            return self._explicit_client_secret
        env_val = os.environ.get("MAESTRO_GOOGLE_CLIENT_SECRET", "").strip()
        if env_val:
            return env_val
        _, csec = _load_oauth_client_json(self.state_dir)
        return csec

    @property
    def headless_token_warning(self) -> bool:
        return bool(self._token_store.headless_token_warning)

    def _get_client(self) -> httpx.Client:
        if self._http_client is not None:
            return self._http_client
        return httpx.Client(timeout=15.0)

    def _should_close_client(self, client: httpx.Client) -> bool:
        return self._http_client is None and client is not None

    def is_configured(self) -> bool:
        return bool(self.client_id and self.client_secret)

    def get_state(self) -> CloudState:
        with self._state_lock:
            if self._state is not None:
                return self._state
            if self.state_path.is_file():
                try:
                    raw = json.loads(self.state_path.read_text(encoding="utf-8"))
                    self._state = CloudState.from_dict(raw)
                    return self._state
                except Exception as exc:
                    logger.warning("Failed loading cloud_state.json: %s", exc)
            self._state = CloudState()
            return self._state

    def save_state(self, state: CloudState) -> None:
        with self._state_lock:
            self._state = state
            _atomic_write_json(self.state_path, state.to_dict(), chmod_0600=False)

    def is_connected(self) -> bool:
        st = self.get_state()
        if st.reauth_required:
            return False
        if not st.email:
            return False
        return self._token_store.get_refresh_token() is not None

    def create_auth_url(self, redirect_uri: str) -> Dict[str, str]:
        if not self.is_configured():
            raise GoogleAuthError("Credenciais OAuth do Google não configuradas.")
        verifier, challenge = _generate_pkce_pair()
        state = secrets.token_urlsafe(32)
        with self._state_lock:
            self._pending_flow = _PendingAuthFlow(
                state=state,
                code_verifier=verifier,
                redirect_uri=redirect_uri,
                expires_mono=self._monotonic() + STATE_TTL_SEC,
            )
        params = {
            "client_id": self.client_id,
            "redirect_uri": redirect_uri,
            "response_type": "code",
            "scope": " ".join(GOOGLE_OAUTH_SCOPES),
            "access_type": "offline",
            "prompt": "consent",
            "code_challenge": challenge,
            "code_challenge_method": "S256",
            "state": state,
        }
        return {
            "auth_url": f"{GOOGLE_AUTH_ENDPOINT}?{urllib.parse.urlencode(params)}",
            "state": state,
        }

    def handle_callback(self, code: str, state: str) -> Dict[str, Any]:
        if not code or not state:
            raise ValueError("Parâmetros OAuth ausentes.")
        with self._state_lock:
            flow = self._pending_flow
            if flow is None:
                raise ValueError("Fluxo de autenticação inválido ou já utilizado.")
            if self._monotonic() > flow.expires_mono:
                self._pending_flow = None
                raise ValueError("Fluxo de autenticação expirado. Tente novamente.")
            if not secrets.compare_digest(flow.state, state):
                raise ValueError("Estado CSRF inválido.")
            self._pending_flow = None

        client = self._get_client()
        try:
            resp = client.post(
                GOOGLE_TOKEN_ENDPOINT,
                data={
                    "client_id": self.client_id,
                    "client_secret": self.client_secret,
                    "code": code,
                    "code_verifier": flow.code_verifier,
                    "grant_type": "authorization_code",
                    "redirect_uri": flow.redirect_uri,
                },
            )
            if resp.status_code != 200:
                raise GoogleAuthError(f"Falha ao trocar código OAuth (HTTP {resp.status_code}).")
            tok_data = resp.json()
            access_token = str(tok_data.get("access_token") or "")
            refresh_token = str(tok_data.get("refresh_token") or "")
            expires_in = float(tok_data.get("expires_in") or 3600.0)
            if not access_token:
                raise GoogleAuthError("Resposta OAuth sem access_token.")

            email: Optional[str] = None
            ui_resp = client.get(
                GOOGLE_USERINFO_ENDPOINT,
                headers={"Authorization": f"Bearer {access_token}"},
            )
            if ui_resp.status_code == 200:
                email = str(ui_resp.json().get("email") or "").strip() or None
        finally:
            if self._should_close_client(client):
                client.close()

        if refresh_token:
            self._token_store.set_refresh_token(refresh_token)
        elif self._token_store.get_refresh_token() is None:
            raise GoogleAuthError(
                "O Google não retornou permissão persistente (refresh_token). Revogue o app e tente novamente."
            )

        with self._refresh_lock:
            self._access_token = access_token
            self._access_token_expires_mono = self._monotonic() + max(60.0, expires_in)

        st = self.get_state()
        st.email = email or st.email or "conta-conectada"
        st.reauth_required = False
        self.save_state(st)
        return {"email": st.email, "headless_token_warning": self.headless_token_warning}

    def get_access_token(self, force_refresh: bool = False) -> str:
        with self._refresh_lock:
            now = self._monotonic()
            if (
                not force_refresh
                and self._access_token
                and now < (self._access_token_expires_mono - 60.0)
            ):
                return self._access_token

            refresh_token = self._token_store.get_refresh_token()
            if not refresh_token:
                st = self.get_state()
                st.reauth_required = True
                self.save_state(st)
                raise GoogleReauthRequiredError("Conta Google não conectada.")

            if not self.is_configured():
                raise GoogleAuthError("Credenciais OAuth do Google não configuradas.")

            client = self._get_client()
            try:
                resp = client.post(
                    GOOGLE_TOKEN_ENDPOINT,
                    data={
                        "client_id": self.client_id,
                        "client_secret": self.client_secret,
                        "refresh_token": refresh_token,
                        "grant_type": "refresh_token",
                    },
                )
            finally:
                if self._should_close_client(client):
                    client.close()

            if resp.status_code == 400:
                try:
                    err_code = str(resp.json().get("error") or "")
                except Exception:
                    err_code = ""
                if err_code == "invalid_grant":
                    self._access_token = None
                    self._access_token_expires_mono = 0.0
                    st = self.get_state()
                    st.reauth_required = True
                    self.save_state(st)
                    raise GoogleReauthRequiredError(
                        "Sessão Google expirada ou revogada. Conecte novamente."
                    )
            if resp.status_code != 200:
                raise GoogleAuthError(f"Falha ao renovar acesso Google (HTTP {resp.status_code}).")

            tok_data = resp.json()
            access_token = str(tok_data.get("access_token") or "")
            expires_in = float(tok_data.get("expires_in") or 3600.0)
            if not access_token:
                raise GoogleAuthError("Resposta de renovação sem access_token.")
            self._access_token = access_token
            self._access_token_expires_mono = self._monotonic() + max(60.0, expires_in)
            st = self.get_state()
            if st.reauth_required:
                st.reauth_required = False
                self.save_state(st)
            return access_token

    def disconnect(self) -> None:
        refresh_token = self._token_store.get_refresh_token()
        if refresh_token:
            client = self._get_client()
            try:
                client.post(GOOGLE_REVOKE_ENDPOINT, data={"token": refresh_token})
            except Exception as exc:
                logger.debug("Best-effort token revoke failed: %s", exc)
            finally:
                if self._should_close_client(client):
                    client.close()

        self._token_store.delete_refresh_token()
        with self._refresh_lock:
            self._access_token = None
            self._access_token_expires_mono = 0.0

        st = self.get_state()
        client_id_keep = st.client_instance_id
        cleared = CloudState(client_instance_id=client_id_keep)
        self.save_state(cleared)
