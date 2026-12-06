"""An independently packaged plugin that declares its settings dependency."""

from pydantic_settings import BaseSettings

from echo_agent.plugins import PluginContext


class ProbeSettings(BaseSettings):
    echo_installed_settings_probe: str


def activate(context: PluginContext) -> None:
    if ProbeSettings().echo_installed_settings_probe != context.plugin_config["expected"]:
        raise ValueError("The plugin did not read its setting from the environment")
