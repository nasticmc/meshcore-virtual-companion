import { EventEmitter } from 'node:events';
import mqtt from 'mqtt';
import { decodeFrame, encodeFrame } from './bridge.js';

export class BridgeReceiver extends EventEmitter {
  constructor(url, secret, options = {}) { super(); this.url=url; this.secret=secret; this.options=options; this.client=null; }
  async connect() {
    if (this.client) return;
    const client=this.client=mqtt.connect(this.url,{...this.options,reconnectPeriod:1000,resubscribe:false});
    let initial=true, settle;
    const ready=new Promise(resolve=>{settle=resolve});
    const settleInitial=()=>{if(initial){initial=false;settle();}};
    client.on('error',error=>{this.emit('status','error');this.emit('failure',error);settleInitial()});
    client.on('reconnect',()=>this.emit('status','reconnecting'));
    client.on('close',()=>this.emit('status','disconnected'));
    client.on('message',(topic,payload)=>{if(topic!=='meshcore/bridge/packets')return;try{this.emit('packet',decodeFrame(payload,this.secret))}catch{this.emit('invalid')}});
    client.on('connect',()=>{
      client.subscribe('meshcore/bridge/packets',{qos:0},(error,granted)=>{
        if(error||!granted?.length||granted.some(item=>item.qos===128)){this.emit('status','error');settleInitial();if(this.client===client)client.reconnect();return;}
        this.emit('status','connected');settleInitial();
      });
    });
    this.emit('status','reconnecting');
    return ready;
  }
  async reconfigure(url, options = {}) { await this.close(); this.url=url; this.options=options; await this.connect(); }
  async publish(packet) { if(!this.client?.connected)throw new Error('Broker disconnected');await this.client.publishAsync('meshcore/bridge/packets',encodeFrame(packet,this.secret),{qos:0,retain:false}); }
  async close() { if(this.client){const client=this.client;this.client=null;await client.endAsync(true);} }
}
