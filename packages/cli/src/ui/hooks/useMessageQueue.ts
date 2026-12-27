/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { QueueChangeReason } from '@google/gemini-cli-core';
import { StreamingState } from '../types.js';

export interface UseMessageQueueOptions {
  isConfigInitialized: boolean;
  streamingState: StreamingState;
  submitQuery: (query: string) => void;
  isMcpReady: boolean;
  isCompressing?: boolean;
  shellModeActive?: boolean;
  /** Called after a message is added, with the resulting queue. */
  onMessageQueued?: (message: string, queue: readonly string[]) => void;
  /** Called after the queue is emptied, with the messages that left it. */
  onQueueEmptied?: (
    reason: QueueChangeReason,
    removed: readonly string[],
  ) => void;
}

export interface UseMessageQueueReturn {
  messageQueue: string[];
  addMessage: (message: string) => void;
  clearQueue: () => void;
  getQueuedMessagesText: () => string;
  popAllMessages: () => string | undefined;
}

/**
 * Hook for managing message queuing during streaming responses.
 * Allows users to queue messages while the AI is responding and automatically
 * sends them when streaming completes.
 */
export function useMessageQueue({
  isConfigInitialized,
  streamingState,
  submitQuery,
  isMcpReady,
  isCompressing = false,
  shellModeActive = false,
  onMessageQueued,
  onQueueEmptied,
}: UseMessageQueueOptions): UseMessageQueueReturn {
  const [messageQueue, setMessageQueue] = useState<string[]>([]);
  // Always holds the latest queue, so that several changes between two renders
  // build on each other and are reported with the right contents.
  const queueRef = useRef<string[]>([]);

  const updateQueue = useCallback((queue: string[]) => {
    queueRef.current = queue;
    setMessageQueue(queue);
  }, []);

  // Add a message to the queue
  const addMessage = useCallback(
    (message: string) => {
      const trimmedMessage = message.trim();
      if (trimmedMessage.length > 0) {
        const queue = [...queueRef.current, trimmedMessage];
        updateQueue(queue);
        onMessageQueued?.(trimmedMessage, queue);
      }
    },
    [updateQueue, onMessageQueued],
  );

  // Empty the queue and return the messages that were in it
  const takeAllMessages = useCallback(
    (reason: QueueChangeReason): string[] => {
      const removed = queueRef.current;
      if (removed.length > 0) {
        updateQueue([]);
        onQueueEmptied?.(reason, removed);
      }
      return removed;
    },
    [updateQueue, onQueueEmptied],
  );

  // Clear the entire queue
  const clearQueue = useCallback(() => {
    takeAllMessages(QueueChangeReason.Cancel);
  }, [takeAllMessages]);

  // Get all queued messages as a single text string
  const getQueuedMessagesText = useCallback(() => {
    if (messageQueue.length === 0) return '';
    return messageQueue.join('\n\n');
  }, [messageQueue]);

  // Pop all messages from the queue and return them as a single string
  const popAllMessages = useCallback(() => {
    const messages = takeAllMessages(QueueChangeReason.Edit);
    return messages.length > 0 ? messages.join('\n\n') : undefined;
  }, [takeAllMessages]);

  // Process queued messages when streaming becomes idle
  useEffect(() => {
    if (
      isConfigInitialized &&
      streamingState === StreamingState.Idle &&
      !isCompressing &&
      !shellModeActive &&
      isMcpReady &&
      messageQueue.length > 0
    ) {
      // Clear the queue and submit
      const messages = takeAllMessages(QueueChangeReason.Submit);
      if (messages.length > 0) {
        // Combine all messages with double newlines for clarity
        submitQuery(messages.join('\n\n'));
      }
    }
  }, [
    isConfigInitialized,
    streamingState,
    isMcpReady,
    messageQueue,
    takeAllMessages,
    submitQuery,
    isCompressing,
    shellModeActive,
  ]);

  return {
    messageQueue,
    addMessage,
    clearQueue,
    getQueuedMessagesText,
    popAllMessages,
  };
}
