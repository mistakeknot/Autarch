// @vitest-environment jsdom
import { act, type ComponentType } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AsksData, OwedAsk } from "../ui/asks.js";

const sdk=vi.hoisted(()=>({
  rpc:{call:vi.fn()},
  home: null as ComponentType<{subPath?:string; experimental_activationId?:number}> | null,
  nav:{
    toPluginPanel:vi.fn(),toThread:vi.fn(),openThreadPanel:vi.fn(),
    experimental_supportsThreadSplitFraction: true as true | undefined,
  },
  sidebar: { status: "ready", projects: [{id: "proj_fixture", name: "Autarch"}], threads: [] as {
    id: string; title: string; projectId: string; isArchived: boolean;
  }[] },
  layout: null as { panes: { threadId: string | null }[] } | null,
  canSplit: true,
}));
vi.mock("@get-bb/plugin-sdk/app",()=>({
  definePluginApp:(setup:(app:unknown)=>void)=>{
    setup({slots:{navPanel:(slot:{component:typeof sdk.home})=>{sdk.home=slot.component;},threadPanelAction:()=>{}}});
    return {};
  },
  useRpc:()=>sdk.rpc,
  useBbNavigate:()=>sdk.nav,
  experimental_useSidebarThreads:()=>sdk.sidebar,
  experimental_useSidebarThreadSplit:()=>({isAvailable:sdk.canSplit}),
  useSidebarSplitLayout:()=>sdk.layout,
  useRealtime:()=>{},
  ThreadChat:()=>null,
  experimental_Icon:()=>null,
}));
import "../app.js";
import { clickStarted } from "../ui/clicktiming.js";

const HomePage = sdk.home;
if (!HomePage) throw new Error("Citadel nav panel was not registered");
const first:OwedAsk={id:"fixture-first",key:"FAKE-1",project:"fixture",thread:"thr_fixture",subject:"First comparison",asker:"thread",filed_at:"2030-01-01T00:00:00Z",revision:"fixture-revision",ask:{question:"Which variant?",options:[{id:"first",label:"First variant",kind:"ruling-only"},{id:"second",label:"Second variant",kind:"ruling-only"}]}};
const second:OwedAsk={...first,id:"fixture-second",key:"FAKE-2",subject:"Second comparison"};
let root:Root,host:HTMLDivElement;
let activationId = 0;
const originalScroll=Object.getOwnPropertyDescriptor(HTMLElement.prototype,"scrollIntoView");
beforeEach(()=>{
  activationId += 2;
  vi.clearAllMocks();localStorage.clear();
  sdk.sidebar.status = "ready";
  sdk.sidebar.threads = [];
  sdk.layout = null;
  sdk.canSplit = true;
  sdk.nav.experimental_supportsThreadSplitFraction = true;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("requestAnimationFrame",(cb:FrameRequestCallback)=>{cb(0);return 1;});
  Object.defineProperty(HTMLElement.prototype,"scrollIntoView",{value:vi.fn(),configurable:true});
  const asks:AsksData={owed:[first,second],runbook:[],lane:[],asks:[],undeliverable:[],failures:[],uncertain:[],delegation:{settings:{},suspended:false},machineOwners:{}};
  sdk.rpc.call.mockImplementation(async(name:string)=>{
    switch(name){
      case "listAsks":return asks;
      case "queue":return {rows:[],bindings:[],inactive_projects:[],legacy:{count:0,owed:[],runbook:[],machine:{lane:[],asks:[]}}};
      case "catchup":return {items:[]};
      case "health":return {ready:true};
      case "waiting":return {decide:2,later:0,held:0,updates:0,definition:0,suspended:false};
      case "conversationUnread":return {unread:{}};
      case "learn":return {ok:true,enabled:false,cards:[]};
      case "ideas":return {ok:true,ideas:[],show:false};
      case "updateInfo":return {status:null,pending:false};
      case "cardState":return {found:true,state:"picked",title:"Closed comparison"};
      case "setViewing":case "clickTiming":return {ok:true};
      default:throw new Error(`Unexpected fixture RPC: ${name}`);
    }
  });
  host=document.createElement("div");document.body.append(host);root=createRoot(host);
});
afterEach(async()=>{
  await act(async()=>root.unmount());host.remove();vi.restoreAllMocks();vi.unstubAllGlobals();
  if(originalScroll)Object.defineProperty(HTMLElement.prototype,"scrollIntoView",originalScroll);
  else Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
});
const calls=(method:string)=>sdk.rpc.call.mock.calls.filter(([name])=>name===method);

const intercom = {id:"thr_intercom", title:"Masaq' | intercom", projectId:"proj_fixture", isArchived:false};

it("opens the exact active intercom in the owning project at one third on the registered Citadel route", async () => {
  sdk.sidebar.threads = [
    {...intercom, id:"thr_archive", isArchived:true},
    {...intercom, id:"thr_other", projectId:"proj_other"},
    {...intercom, id:"thr_prefix", title:intercom.title + " next"},
    intercom,
  ];
  await act(async()=>root.render(<HomePage subPath="" experimental_activationId={activationId}/>));
  expect(sdk.nav.toThread).toHaveBeenCalledExactlyOnceWith(intercom.id, {split:true, splitFraction:1/3});
  await act(async()=>root.render(<HomePage subPath="" experimental_activationId={activationId}/>));
  expect(sdk.nav.toThread).toHaveBeenCalledTimes(1);
});

it.each(["older host", "compact", "occupied", "existing pair", "missing", "ambiguous", "unavailable", "card link", "passive root"])(
  "leaves Citadel usable without requesting another pane for %s",
  async (scenario) => {
    sdk.sidebar.threads = [intercom];
    if (scenario === "older host") sdk.nav.experimental_supportsThreadSplitFraction = undefined;
    if (scenario === "compact") sdk.canSplit = false;
    if (scenario === "occupied") sdk.layout = {panes:[{threadId:null},{threadId:"thr_unrelated"}]};
    if (scenario === "existing pair") sdk.layout = {panes:[{threadId:null},{threadId:intercom.id}]};
    if (scenario === "missing") sdk.sidebar.threads = [];
    if (scenario === "ambiguous") sdk.sidebar.threads.push({...intercom,id:"thr_second"});
    if (scenario === "unavailable") sdk.sidebar.status = "error";
    await act(async()=>root.render(<HomePage subPath={scenario === "card link" ? "FAKE-1" : ""}
      experimental_activationId={scenario === "passive root" ? undefined : activationId}/>));
    expect(sdk.nav.toThread).not.toHaveBeenCalled();
    expect(host.querySelector('[data-decision="fixture-first"]')).not.toBeNull();
  },
);

it.each([
  ["selected card", '[data-queue-id="fixture-second"]', '[data-decision="fixture-second"]'],
  ["selected list", '[data-queue-tab="later"]', '[data-queue-tab="later"][aria-selected="true"]'],
])("restores the %s through the host's transition to a split", async (_view, select, active) => {
  sdk.sidebar.status = "loading";
  await act(async()=>root.render(<HomePage subPath="" experimental_activationId={activationId}/>));
  await act(async()=>host.querySelector<HTMLButtonElement>(select)!.click());
  expect(host.querySelector(active)).not.toBeNull();
  sdk.sidebar.status = "ready";
  sdk.sidebar.threads = [intercom];
  await act(async()=>root.render(<HomePage subPath="" experimental_activationId={activationId}/>));
  expect(sdk.nav.toThread).toHaveBeenCalledTimes(1);
  sdk.layout = {panes:[{threadId:null},{threadId:intercom.id}]};
  await act(async()=>root.render(<HomePage key="split" subPath="" experimental_activationId={activationId}/>));
  expect(host.querySelector(active)).not.toBeNull();
  expect(sdk.nav.toThread).toHaveBeenCalledTimes(1);
});

it("keeps intercom closed through the host remount and reopens it on the next explicit activation", async () => {
  sdk.sidebar.threads = [intercom];
  await act(async()=>root.render(<HomePage key="single" experimental_activationId={activationId}/>));
  expect(sdk.nav.toThread).toHaveBeenCalledTimes(1);

  sdk.layout = {panes:[{threadId:null},{threadId:intercom.id}]};
  await act(async()=>root.render(<HomePage key="split" experimental_activationId={activationId}/>));
  await act(async()=>host.querySelector<HTMLButtonElement>('[data-queue-id="fixture-second"]')!.click());
  sdk.layout = null;
  await act(async()=>root.render(<HomePage key="single" experimental_activationId={activationId}/>));
  expect(sdk.nav.toThread).toHaveBeenCalledTimes(1);
  expect(host.querySelector('[data-decision="fixture-second"]')).not.toBeNull();

  await act(async()=>root.render(<HomePage key="single" experimental_activationId={activationId + 1}/>));
  expect(sdk.nav.toThread).toHaveBeenCalledTimes(2);
});

it("consumes an occupied activation without opening later when the layout clears", async () => {
  sdk.sidebar.threads = [intercom];
  sdk.layout = {panes:[{threadId:null},{threadId:"thr_unrelated"}]};
  await act(async()=>root.render(<HomePage key="occupied" experimental_activationId={activationId}/>));
  sdk.layout = null;
  await act(async()=>root.render(<HomePage key="single" experimental_activationId={activationId}/>));
  expect(sdk.nav.toThread).not.toHaveBeenCalled();
});

it("lets an explicit activation reach the root from a card link", async () => {
  sdk.sidebar.threads = [intercom];
  await act(async()=>root.render(<HomePage subPath="FAKE-1" experimental_activationId={activationId}/>));
  expect(sdk.nav.toThread).not.toHaveBeenCalled();

  await act(async()=>root.render(<HomePage subPath="" experimental_activationId={activationId}/>));
  expect(sdk.nav.toThread).toHaveBeenCalledTimes(1);
});

it("renders an open option subPath as a suggestion without answering or writing viewing markers",async()=>{
  await act(async()=>root.render(<HomePage subPath="FAKE-1/option/first"/>));
  const card=host.querySelector('[data-decision="fixture-first"]')!;
  expect(card).not.toBeNull();
  const option=card.querySelector('[data-option="first"]')!;
  expect(option.getAttribute("data-suggested")).toBe("true");
  expect(option.getAttribute("aria-pressed")).not.toBe("true");
  const status=card.querySelector('[data-cujgel-suggestion]')!;
  expect(status.textContent).toBe("Suggested from Cujgel: tap it to answer.");
  expect(option.getAttribute("aria-describedby")).toBe(status.id);
  expect(host.querySelector('[data-card-option-notice]')).toBeNull();
  for(const method of ["pick","note","setViewing","clickTiming"])expect(calls(method)).toHaveLength(0);
});

it("renders a stale option subPath as a notice and leaves fallback viewing and paint timings working",async()=>{
  clickStarted();
  await act(async()=>root.render(<HomePage subPath="FAKE-3/option/first"/>));
  expect(host.querySelector('[data-card-option-notice]')?.textContent).toContain("not open");
  expect(host.querySelector('[data-suggested]')).toBeNull();
  expect(host.querySelector('[data-cujgel-suggestion]')).toBeNull();
  expect(calls("setViewing").map(([,args])=>args)).toContainEqual({decision_id:"fixture-first"});
  expect(calls("clickTiming").some(([,args])=>args.kind==="paint")).toBe(true);
  sdk.rpc.call.mockClear();
  await act(async()=>host.querySelector<HTMLButtonElement>('[data-queue-id="fixture-second"]')!.click());
  expect(host.querySelector('[data-decision="fixture-second"]')).not.toBeNull();
  expect(calls("setViewing").map(([,args])=>args)).toContainEqual({decision_id:"fixture-second"});
  expect(calls("clickTiming").some(([,args])=>args.kind==="paint")).toBe(true);
  expect(calls("pick")).toHaveLength(0);
});
