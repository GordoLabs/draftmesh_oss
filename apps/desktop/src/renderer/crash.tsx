import { Component, type ReactNode } from "react";

/** A drawing error must not leave a blank window: the work goes on in the main process regardless. */
export class CrashScreen extends Component<{ children: ReactNode }, { crashed: boolean }> {
  state = { crashed: false };
  static getDerivedStateFromError() {
    return { crashed: true };
  }
  render() {
    if (!this.state.crashed) return this.props.children;
    return (
      <div className="crash" role="alert">
        <h1>This screen stopped working</h1>
        <p>Your deployment is not affected, and anything already under way continues.</p>
        <button type="button" className="button primary" autoFocus onClick={() => this.setState({ crashed: false })}>Show it again</button>
      </div>
    );
  }
}
