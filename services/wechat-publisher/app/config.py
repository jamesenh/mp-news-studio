"""微信发布服务配置加载。

安全边界：
- AppSecret 仅在发布服务本地加载，绝不通过 HTTP 响应或日志暴露。
- 支持三种配置来源（按优先级）：
  1. WECHAT_ACCOUNTS_YAML 指定的独立 YAML 文件
  2. WECHAT_APP_ID + WECHAT_APP_SECRET 环境变量（单账号）
  3. 回退读取本机 wechat-publisher skill 的 wechat-publisher.yaml
"""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, List, Optional

import yaml


SERVICE_ROOT = Path(__file__).resolve().parent.parent


def _load_dotenv_if_present() -> None:
    env_path = SERVICE_ROOT / ".env"
    if not env_path.exists():
        return
    for raw_line in env_path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        value = value.strip().strip('"').strip("'")
        if key:
            os.environ.setdefault(key, value)


_load_dotenv_if_present()


class ConfigError(RuntimeError):
    """配置缺失或不合法。"""


@dataclass(frozen=True)
class AccountConfig:
    key: str
    name: str
    app_id: str
    app_secret: str
    author: str = ""
    theme: str = "refined-blue"
    allow_free_publish: bool = False
    is_default: bool = False

    def public_dict(self) -> Dict[str, Any]:
        """安全脱敏视图，不包含 app_secret。"""
        preview = (self.app_id[:8] + "...") if len(self.app_id) > 8 else self.app_id
        return {
            "key": self.key,
            "name": self.name,
            "app_id_preview": preview,
            "author": self.author,
            "theme": self.theme,
            "allow_free_publish": self.allow_free_publish,
            "is_default": self.is_default,
        }


@dataclass(frozen=True)
class ServiceSettings:
    host: str
    port: int
    auth_token: str
    data_dir: Path
    default_account: Optional[str]
    allow_free_publish_default: bool
    skill_dir: Optional[Path]
    accounts_yaml: Optional[Path]


def _parse_bool(val: Any, default: bool = False) -> bool:
    if val is None:
        return default
    if isinstance(val, bool):
        return val
    return str(val).strip().lower() in {"1", "true", "yes", "on"}


def _default_skill_dir() -> Optional[Path]:
    env_val = os.getenv("WECHAT_SKILL_DIR", "").strip()
    if env_val:
        p = Path(env_val)
        return p if p.exists() else None
    candidate = Path.home() / ".agents" / "skills" / "wechat-publisher"
    return candidate if candidate.exists() else None


def get_settings() -> ServiceSettings:
    data_dir_raw = os.getenv("WECHAT_SERVICE_DATA_DIR", "").strip()
    if data_dir_raw:
        data_dir = Path(data_dir_raw)
        if not data_dir.is_absolute():
            data_dir = (SERVICE_ROOT / data_dir).resolve()
    else:
        data_dir = (SERVICE_ROOT / "data").resolve()
    data_dir.mkdir(parents=True, exist_ok=True)

    accounts_yaml_raw = os.getenv("WECHAT_ACCOUNTS_YAML", "").strip()
    accounts_yaml = Path(accounts_yaml_raw).resolve() if accounts_yaml_raw else None

    return ServiceSettings(
        host=os.getenv("WECHAT_SERVICE_HOST", "127.0.0.1").strip() or "127.0.0.1",
        port=int(os.getenv("WECHAT_SERVICE_PORT", "8788")),
        auth_token=os.getenv("WECHAT_SERVICE_AUTH_TOKEN", "").strip(),
        data_dir=data_dir,
        default_account=os.getenv("WECHAT_DEFAULT_ACCOUNT", "").strip() or None,
        allow_free_publish_default=_parse_bool(os.getenv("WECHAT_ALLOW_FREE_PUBLISH"), False),
        skill_dir=_default_skill_dir(),
        accounts_yaml=accounts_yaml,
    )


def _load_accounts_from_yaml(yaml_path: Path, allow_free_publish_default: bool) -> Dict[str, AccountConfig]:
    with open(yaml_path, "r", encoding="utf-8") as f:
        raw = yaml.safe_load(f) or {}
    accounts_raw = raw.get("accounts") or {}
    if not isinstance(accounts_raw, dict) or not accounts_raw:
        raise ConfigError(f"配置文件中未找到 accounts 字段: {yaml_path}")

    default_key = str(raw.get("default") or "").strip()
    result: Dict[str, AccountConfig] = {}
    for key, item in accounts_raw.items():
        if not isinstance(item, dict):
            continue
        app_id = str(item.get("app_id") or "").strip()
        app_secret = str(item.get("app_secret") or "").strip()
        if not app_id or not app_secret:
            continue
        result[key] = AccountConfig(
            key=key,
            name=str(item.get("name") or key),
            app_id=app_id,
            app_secret=app_secret,
            author=str(item.get("author") or ""),
            theme=str(item.get("theme") or "refined-blue"),
            allow_free_publish=_parse_bool(item.get("allow_free_publish"), allow_free_publish_default),
            is_default=(key == default_key),
        )
    if not result:
        raise ConfigError(f"配置文件中无可用公众号账号（缺少 app_id/app_secret）: {yaml_path}")
    return result


def load_accounts(settings: Optional[ServiceSettings] = None) -> Dict[str, AccountConfig]:
    settings = settings or get_settings()

    # 1. 显式指定的独立 YAML
    if settings.accounts_yaml:
        if not settings.accounts_yaml.exists():
            raise ConfigError(f"WECHAT_ACCOUNTS_YAML 指向的文件不存在: {settings.accounts_yaml}")
        return _load_accounts_from_yaml(settings.accounts_yaml, settings.allow_free_publish_default)

    # 2. 单账号环境变量模式
    env_app_id = os.getenv("WECHAT_APP_ID", "").strip()
    env_app_secret = os.getenv("WECHAT_APP_SECRET", "").strip()
    if env_app_id and env_app_secret:
        key = settings.default_account or os.getenv("WECHAT_ACCOUNT_NAME", "default").strip() or "default"
        return {
            key: AccountConfig(
                key=key,
                name=os.getenv("WECHAT_ACCOUNT_NAME", key).strip() or key,
                app_id=env_app_id,
                app_secret=env_app_secret,
                author=os.getenv("WECHAT_DEFAULT_AUTHOR", "").strip(),
                theme=os.getenv("WECHAT_DEFAULT_THEME", "refined-blue").strip() or "refined-blue",
                allow_free_publish=settings.allow_free_publish_default,
                is_default=True,
            )
        }

    # 3. 回退复用本机 wechat-publisher skill 配置
    if settings.skill_dir:
        skill_yaml = settings.skill_dir / "wechat-publisher.yaml"
        if skill_yaml.exists():
            return _load_accounts_from_yaml(skill_yaml, settings.allow_free_publish_default)

    raise ConfigError(
        "未找到公众号配置。请设置 WECHAT_ACCOUNTS_YAML、WECHAT_APP_ID/WECHAT_APP_SECRET，"
        "或确保本机 wechat-publisher.yaml 存在。"
    )


def get_account(account_key: Optional[str] = None, settings: Optional[ServiceSettings] = None) -> AccountConfig:
    settings = settings or get_settings()
    accounts = load_accounts(settings)

    target = (account_key or settings.default_account or "").strip()
    if target:
        if target not in accounts:
            raise ConfigError(f"账号 '{target}' 不存在，可用账号: {', '.join(accounts.keys())}")
        return accounts[target]

    for acc in accounts.values():
        if acc.is_default:
            return acc
    return next(iter(accounts.values()))


def list_public_accounts(settings: Optional[ServiceSettings] = None) -> List[Dict[str, Any]]:
    accounts = load_accounts(settings)
    return [acc.public_dict() for acc in accounts.values()]
