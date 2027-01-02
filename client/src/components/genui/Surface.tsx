import { Component, type ReactNode } from "react";
import { Declarative } from "./Declarative";
import { Sandbox } from "./Sandbox";
import type { SurfaceProps } from "./protocol";
import "./surface.css";

class Boundary extends Component<{ children: ReactNode; onFailure: (error: string) => void }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch() {
    this.props.onFailure("交互内容格式不正确");
  }
  render() {
    return this.state.failed ? null : this.props.children;
  }
}

export function Surface(props: SurfaceProps) {
  return (
    <Boundary onFailure={props.onFailure}>
      {props.spec.mode === "sandbox" ? <Sandbox {...props} /> : <Declarative {...props} />}
    </Boundary>
  );
}
