"use client"
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { initialMessagesTemplate, scrollToEnd, type Message } from '@/lib/utils';
import ChatBubble from './ChatBubble';
import { useChatStream } from './useChatStream';
import ChatInput from './ChatInput';
import ProcessingBanner, { type ProcessingState } from './ProcessingBanner';
import { useAStore } from '@/store/store';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import axios from 'axios';
import { navigate } from '@/app/chat/actions';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';

type Props = {
  chatId: string
}

type ChatDetails = {
  messages: { id: number; role: 'user' | 'assistant'; content: string }[]
  file_key: string
  processing: ProcessingState
}

const POLL_MS = 2000;

const ChatWindow = ({ chatId }: Props) => {
  const setPdfKey = useAStore((state) => state.setPdfKey);
  const queryClient = useQueryClient();
  const [retrying, setRetrying] = useState(false);

  const showError = useCallback((message: string) => toast(message), []);
  const { messages, setMessages, input, setInput, isLoading, send } = useChatStream(chatId, showError);

  // chat details; polled while the PDF is still being processed. After the first
  // load only the status is fetched: messages are kept locally by useChatStream.
  const { data, isPending, isError, isFetchedAfterMount } = useQuery({
    queryKey: ['chat', chatId],
    queryFn: async () => {
      const prev = queryClient.getQueryData<ChatDetails>(['chat', chatId]);
      // no one can chat before the PDF is ready, so while it's processing the
      // messages can't have changed
      if (prev && (prev.processing.status === 'pending' || prev.processing.status === 'processing')) {
        const { data } = await axios.get<Pick<ChatDetails, 'processing'>>(`/api/chat/${chatId}?fields=status`);
        return { ...prev, processing: data.processing };
      }
      return (await axios.get<ChatDetails>(`/api/chat/${chatId}`)).data;
    },
    refetchInterval: (query) => {
      const status = query.state.data?.processing.status;
      return status === 'pending' || status === 'processing' ? POLL_MS : false;
    },
  });

  // load saved messages once per chat, from a fresh fetch rather than a cached
  // copy from an earlier visit (which may be missing newer messages)
  const loadedFor = useRef<string | null>(null);
  useEffect(() => {
    if (!data || !isFetchedAfterMount || loadedFor.current === chatId) return;
    loadedFor.current = chatId;
    const saved: Message[] = data.messages.map((m) => ({ id: String(m.id), role: m.role, content: m.content }));
    setMessages(saved.length ? saved : initialMessagesTemplate);
    setPdfKey(data.file_key);
  }, [data, isFetchedAfterMount, chatId, setMessages, setPdfKey]);

  useEffect(() => {
    if (isError) {
      toast("Something went wrong");
      navigate('/chat');
    }
  }, [isError]);

  const containerRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    setTimeout(() => scrollToEnd(containerRef), 100)
  }, [messages])

  const retry = async () => {
    setRetrying(true);
    try {
      await axios.post(`/api/chat/${chatId}/retry`);
      await queryClient.invalidateQueries({ queryKey: ['chat', chatId] });
    } catch {
      toast("Couldn't restart processing");
    } finally {
      setRetrying(false);
    }
  };

  if (isPending || !data) {
    return (
      <div className='flex w-full h-full justify-center items-center'>
        <Loader2 className='animate-spin h-10 w-10' />
      </div>
    )
  }

  const ready = data.processing.status === 'ready';

  return (
    <>
      <ProcessingBanner state={data.processing} onRetry={retry} retrying={retrying} />
      <div className='overflow-auto mb-3 grow no-scrollbar' ref={containerRef}>
        {messages.map(({ id, role, content, sources }: Message) => (
          <ChatBubble
            key={id}
            id={id}
            role={role}
            content={content}
            sources={sources ?? []}
          />
        ))}
      </div>
      <ChatInput
        inputChangeHandler={(e) => setInput(e.target.value)}
        input={input}
        submitHandler={(e) => { e.preventDefault(); if (ready) send(input); }}
        isLoading={isLoading}
        disabled={!ready}
      />
    </>
  )
}

export default ChatWindow
