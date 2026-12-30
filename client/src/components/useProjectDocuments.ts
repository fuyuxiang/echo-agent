import { useEffect, useState } from "react";
import { documentCapabilities, type DocumentCapabilities } from "@/lib/agent-client";
import type { DocumentMode } from "@/lib/project-conversation";

export function useProjectDocuments(scope: string, modelId: string | undefined, files: {id:string;title:string}[]) {
  const documents = modelId ? files.filter(item => /\.(pptx|docx|xlsx|pdf|csv|txt|md)$/i.test(item.title)) : [];
  const key = documents.length ? JSON.stringify([scope,modelId,documents]) : "";
  const [connection,setConnection] = useState<{key:string;caps:DocumentCapabilities}>();
  const [grant,setGrant] = useState<{key:string;ids:string[];mode:DocumentMode;full:boolean}>();
  useEffect(() => {
    let canceled = false;
    setConnection(undefined);
    setGrant(undefined);
    if (key && modelId) void documentCapabilities(modelId).then(caps => {
      if (!canceled && caps?.planner && caps.recipient && caps.revision) setConnection({key,caps});
    }).catch(() => { /* No admissible connection. Existing project references remain available. */ });
    return () => { canceled = true; };
  },[key,modelId]);
  const caps = key && connection?.key === key ? connection.caps : undefined;
  const value = grant?.key === key ? grant : {key,ids:[],mode:"auto" as const,full:false};
  const selected = caps && modelId && value.ids.length
    ? {modelId,revision:caps.revision,assetIds:value.ids,mode:value.mode,full:value.full} : undefined;
  return {
    caps, documents, selected, ...value,
    toggle:(id:string,checked:boolean) => setGrant({...value,ids:checked ? [...value.ids,id] : value.ids.filter(x => x !== id)}),
    setMode:(mode:DocumentMode) => setGrant({...value,mode}),
    setFull:(full:boolean) => setGrant({...value,full}),
    clear:() => setGrant(undefined),
  };
}
