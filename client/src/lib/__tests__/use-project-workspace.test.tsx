import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { useProjectWorkspace } from "../use-project-workspace";
import { useOrgSessionStore } from "@/stores/org-session-store";
import { ProjectRequestFailure } from "../team-project-client";
const request=vi.hoisted(()=>vi.fn());
vi.mock("../team-project-client",async original=>({...await original<object>(),teamProjectRequest:request}));
const snapshot={id:"shared",revision:1,tasks:[],assets:[],members:[]};
beforeEach(()=>{
 request.mockReset().mockResolvedValue(snapshot);
 useOrgSessionStore.setState({hydrated:true,boundaryRevision:1,session:{loggedIn:true,accountId:"a",accountGeneration:1,serverUrl:"https://test",user:{id:"a",username:"a",displayName:"A",role:"member",clearance:0}}});
});
it("waits for the organization identity and then for the project snapshot", async () => {
 const session = useOrgSessionStore.getState().session;
 useOrgSessionStore.setState({ hydrated: false, session: null });
 let finish!: (value: unknown) => void;
 request.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
 const { result } = renderHook(() => useProjectWorkspace("shared"));
 expect(result.current.loading).toBe(true);
 expect(request).not.toHaveBeenCalled();

 act(() => useOrgSessionStore.setState({ hydrated: true, session, boundaryRevision: 2 }));
 await waitFor(() => expect(request).toHaveBeenCalledOnce());
 expect(result.current).toMatchObject({ loading: true, error: "", snapshot: null });
 await act(async () => finish(snapshot));
 expect(result.current).toMatchObject({ loading: false, error: "", snapshot });
});
it("discards a pending snapshot at an account boundary and rejects old mutation closures",async()=>{
 let finish!:(value:unknown)=>void;request.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve;}));
 const {result}=renderHook(()=>useProjectWorkspace("shared"));
 await waitFor(()=>expect(request).toHaveBeenCalledOnce());const old=result.current;
 act(()=>useOrgSessionStore.setState({boundaryRevision:2,session:null}));
 await act(async()=>finish({...snapshot,goal:"上一账号的内容"}));expect(result.current.snapshot).toBeNull();
 const previousCalls=request.mock.calls.length;await expect(old.mutate("createTask",{title:"旧请求"})).rejects.toThrow("身份已变化");await old.refresh();expect(request).toHaveBeenCalledTimes(previousCalls);
});
it("does not replace the real mutation result with a later refresh failure",async()=>{
 const {result}=renderHook(()=>useProjectWorkspace("shared"));await waitFor(()=>expect(result.current.snapshot?.id).toBe("shared"));
 request.mockImplementation(async(action:string)=>{if(action==="createTask")return {id:"saved-task"};throw new Error("连接中断");});
 let response:unknown;await act(async()=>{response=await result.current.mutate("createTask",{title:"已保存"});});expect(response).toEqual({id:"saved-task"});await waitFor(()=>expect(result.current.error).toContain("连接中断"));expect(result.current.snapshot).toBeNull();
});
it("renders a slow first snapshot and coalesces changes and focus without overlapping reads",async()=>{
  vi.useFakeTimers();
  try {
    let inFlight = 0, peak = 0, revision = 0;
    request.mockImplementation(async () => {
      peak = Math.max(peak, ++inFlight);
      await new Promise(resolve => setTimeout(resolve,16000));
      --inFlight;
      return {...snapshot,revision:++revision};
    });
    const {result,unmount} = renderHook(() => useProjectWorkspace("shared"));
    await act(() => vi.advanceTimersByTimeAsync(15000));
    expect(request).toHaveBeenCalledTimes(1);
    act(() => { for (let i=0;i<10;i++) window.dispatchEvent(new Event("focus")); });
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(result.current).toMatchObject({snapshot:{revision:1},loading:false});
    expect(request).toHaveBeenCalledTimes(2);
    await act(() => vi.advanceTimersByTimeAsync(16000));
    expect(result.current.snapshot?.revision).toBe(2);
    expect(request).toHaveBeenCalledTimes(2);
    await act(() => vi.advanceTimersByTimeAsync(58000));
    expect(result.current.snapshot?.revision).toBeGreaterThan(2);
    expect(peak).toBe(1);
    unmount();
  } finally { vi.useRealTimers(); }
});
it("does not replay a queued focus after loss of membership, or restore an old project",async()=>{
  let complete!: (value:unknown) => void;
  request.mockImplementationOnce(() => new Promise(resolve => { complete=resolve; }));
  const {result, rerender} = renderHook(id => useProjectWorkspace(id), {initialProps:"old"});
  act(() => window.dispatchEvent(new Event("focus")));
  rerender("shared");
  await waitFor(() => expect(result.current.snapshot?.id).toBe("shared"));
  await act(async () => complete({...snapshot,id:"old"}));
  expect(result.current.snapshot?.id).toBe("shared");
  request.mockRejectedValueOnce(new Error("403 无权访问"));
  await act(async () => {
    const first = result.current.refresh();
    window.dispatchEvent(new Event("focus"));
    await first;
  });
  expect(request).toHaveBeenCalledTimes(3);
  expect(result.current.snapshot).toBeNull();
  expect(result.current.error).toContain("无权访问");
});
it("a late successful snapshot cannot restore a project after a mutation reports lost access", async () => {
  const {result} = renderHook(() => useProjectWorkspace("shared"));
  await waitFor(() => expect(result.current.snapshot?.id).toBe("shared"));
  let complete!: (value:unknown) => void;
  request.mockImplementationOnce(() => new Promise(resolve => { complete=resolve; }))
    .mockRejectedValueOnce(new Error("403 无权访问"));
  act(() => { void result.current.refresh(); });
  await act(async () => { await expect(result.current.mutate("createTask",{})).rejects.toThrow("无权访问"); });
  await act(async () => complete(snapshot));
  expect(result.current.snapshot).toBeNull();
  expect(result.current.error).toContain("无权访问");
});

it.each([new ProjectRequestFailure("access","只允许项目成员访问"),new Error("已失去项目成员权限")])(
  "两个视图共享一次读取和撤权，迟到快照不能恢复任一视图 · %s", async error => {
    let resolve!: (value:unknown) => void;
    request.mockImplementationOnce(() => new Promise(accept => { resolve=accept; }));
    const left = renderHook(() => useProjectWorkspace("shared"));
    const right = renderHook(() => useProjectWorkspace("shared"));
    expect(request).toHaveBeenCalledTimes(1);
    await act(async () => resolve(snapshot));
    for (const view of [left,right]) expect(view.result.current.snapshot?.revision).toBe(1);
    request.mockImplementationOnce(() => new Promise(accept => { resolve=accept; })).mockRejectedValueOnce(error);
    act(() => { window.dispatchEvent(new Event("focus")); window.dispatchEvent(new Event("focus")); });
    await act(async () => { await expect(right.result.current.mutate("createTask",{})).rejects.toBe(error); });
    await act(async () => resolve({...snapshot,revision:2}));
    expect(request).toHaveBeenCalledTimes(3);
    for (const view of [left,right]) {
      expect(view.result.current.snapshot).toBeNull();
      expect(view.result.current.error).toBe(error.message);
    }
  });

it("操作权限受限不撤销项目读取权限，卸载一个视图不阻断另一个", async () => {
  const left = renderHook(() => useProjectWorkspace("shared"));
  const right = renderHook(() => useProjectWorkspace("shared"));
  await waitFor(() => expect(right.result.current.snapshot?.revision).toBe(1));
  request.mockRejectedValueOnce(new ProjectRequestFailure("forbidden","403 无权修改"));
  await act(async () => { await expect(left.result.current.mutate("createTask",{})).rejects.toThrow("无权修改"); });
  for (const view of [left,right]) expect(view.result.current.snapshot?.revision).toBe(1);
  left.unmount();
  request.mockResolvedValueOnce({...snapshot,revision:3});
  await act(async () => right.result.current.refresh());
  expect(right.result.current.snapshot?.revision).toBe(3);
});
