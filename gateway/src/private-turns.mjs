// One open owner turn. There is no debounce: the first message can run now.
// Only unsent lines go to the next round in the same native conversation.
export function privateTurns(acquire) {
  let open;
  function flush() { open=null; }
  function add({target,id,content,standalone=false}) {
    const single=standalone || !content.trim() || /^\s*\//.test(content);
    if (single || open?.target!==target || open?.count>=12 ||
        (open && open.chars+content.length>6000)) flush();
    if (open) {
      open.push(id,content);
      return null;
    }
    const lines=[];
    let cursor=0;
    const ticket={
      target,turn:acquire(),chars:0,
      get count(){return lines.length;},
      get latest(){return lines.at(-1).id;},
      push(id,content){lines.push({id,content});this.chars+=content.length;},
      pending(){return cursor<lines.length;},
      take(){
        const previous=cursor;
        const content=lines.slice(cursor).map(x=>x.content).join('\n');
        cursor=lines.length;
        return {id:this.latest,content,previous,count:cursor-previous};
      },
      close(){if (open===this) flush();},
      // Check for new messages and close the merge window in the same JS turn.
      claim(){
        if (this.pending()) return false;
        this.close();
        return true;
      }
    };
    ticket.push(id,content);
    if (!single && content.length<=6000) open=ticket;
    return ticket;
  }
  return {add,flush};
}

// Typing uses seq 1. Reserve seq 2 even on an ambiguous progress timeout.
export function progressNotice(notify, {
  delayMs=15000,schedule=setTimeout,cancel=clearTimeout
}={}) {
  let started=false,closed=false,inFlight,sequence=2;
  const timer=schedule(()=>{
    if (closed || inFlight) return;
    sequence=3;
    const state=started?'processing':'queued';
    inFlight=Promise.resolve().then(()=>notify(state,2)).catch(()=>{});
  },delayMs);
  function stop(){closed=true;cancel(timer);}
  return {
    started(){started=true;},
    stop,
    async beforeReply(){stop();await inFlight;return sequence;},
    get sequence(){return sequence;}
  };
}
