import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { ComponentProps } from "react";
import { ProjectExecutionCard } from "../ProjectExecutionCard";

type Props = ComponentProps<typeof ProjectExecutionCard>;
const task:Props["task"]={id:"task",title:"复盘",assigneeId:"owner",creatorId:"owner",assigneeName:"张三",description:"",acceptance:"",revision:3,status:"review",updatedAt:35};
const result={id:"file",sessionId:"session",sessionTitle:"复盘",path:"/private/活动复盘.docx",kind:"edit",cwd:"/private",status:"completed",toolCallId:"test",title:"write",updatedAt:35} as const;
const run={id:"run",actorId:"owner",taskId:"task",sessionId:"session",updatedAt:35,status:"completed",summary:"",modelId:null,expertName:null,expertVersion:null} as const;
const snapshot:Props["snapshot"]={id:"p",name:"123",goal:"",scopeId:"scope",ownerId:"owner",role:"collaborator",members:[],revision:1,updatedAt:35,
  decisions:[],tasks:[task],events:[],assets:[],runs:[run]};
const card:Props={task,snapshot,output:result,actor:"owner",onOpen:vi.fn(),onExecution:vi.fn(),onPreview:vi.fn(),state:"review"};

it("进度更新仅保留一张卡，只有执行者能返回会话、预览尚未送审的本机成果",()=>{
  const view=render(<ProjectExecutionCard {...card} state="attention"/>);
  expect(screen.getByText("等待确认")).toBeVisible();
  fireEvent.click(screen.getByText("打开执行会话"));
  expect(card.onExecution).toHaveBeenCalledWith(snapshot,run);
  view.rerender(<ProjectExecutionCard {...card}/>);
  expect(screen.getAllByRole("article")).toHaveLength(1);
  fireEvent.click(screen.getByText("预览文件"));
  expect(card.onPreview).toHaveBeenCalledWith(result);
  expect(screen.queryByText(/private/)).toBeNull();
  view.rerender(<ProjectExecutionCard {...card} actor="other"/>);
  expect(screen.queryByText(/活动复盘|打开执行会话|预览文件/)).toBeNull();
  view.rerender(<ProjectExecutionCard {...card} task={{...task,deliveryStatus:"submitted"}}/>);
  expect(screen.getByText("审核中")).toBeVisible();
  expect(screen.queryByText("预览文件")).toBeNull();
});
it("过期或后一轮执行不继续显示旧成果",()=>{
  const view=render(<ProjectExecutionCard {...card} state="unknown" task={{...task,status:"in_progress"}}/>);
  expect(screen.getByText(/执行授权已过期/)).toBeVisible();
  expect(screen.queryByText(/活动复盘|打开执行会话/)).toBeNull();
  view.rerender(<ProjectExecutionCard {...card} snapshot={{...snapshot,runs:[run,{...run,id:"next",sessionId:"other",updatedAt:36}]}}/>);
  expect(screen.queryByText(/活动复盘/)).toBeNull();
});
