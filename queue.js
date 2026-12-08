// queue.js - Queue Management

function generateQueueId() {
  state.queueIdCounter++;
  storage.set('queueIdCounter', state.queueIdCounter);
  return state.queueIdCounter;
}

// Ensure existing queue items have IDs
state.queue.forEach(item => {
  if (!item.queueId) item.queueId = generateQueueId();
});

function saveQueue() {
  const persistableQueue = state.queue.filter(mix => !mix.isLocal);
  storage.set('queue', persistableQueue);
  // Recalculate index for persistable queue
  const currentMix = state.queue[state.currentQueueIndex];
  const persistedIndex = currentMix && !currentMix.isLocal 
    ? persistableQueue.findIndex(m => getMixId(m) === getMixId(currentMix))
    : -1;
  storage.set('currentQueueIndex', persistedIndex);
}

function displayQueue() {
  const queueDiv = document.getElementById('queue');
  const totalDuration = calculateTotalDuration();
  const durationText = totalDuration ? ` · ${totalDuration}` : '';
  const playState = aud.paused ? 'Stopped' : 'Playing';
  const queueInfo = state.queue.length > 0 
    ? `<div class="queue-info">${state.currentQueueIndex >= 0 ? `${playState} ${state.currentQueueIndex + 1} of ${state.queue.length}` : `${state.queue.length} mixes`}${durationText}</div>` 
    : '';
  // Sync loop button state in tab bar
  const loopTabBtn = document.getElementById('loopTabBtn');
  if (loopTabBtn) loopTabBtn.classList.toggle('active', state.loopQueue);
  const stopAfterBtn = document.getElementById('stopAfterBtn');
  if (stopAfterBtn) stopAfterBtn.classList.toggle('active', storage.get('afterMixEnds') === 'stop');

  queueDiv.innerHTML = queueInfo + state.queue.map((mix, i) => {
    const djName = mix.artist || getDJName(mix.htmlPath || mix.djPath);
    const djSuffix = mix.isLocal ? '' : ` - ${escapeHtml(djName)}`;
    const deleteBtn = `<button class="delete-btn" onclick="removeFromQueue(${i})" title="Remove from queue">✕</button>`;
    return `<div class="queue-item${i === state.currentQueueIndex ? ' current' : ''}" 
          draggable="true" 
          ondragstart="onDragStart(event, ${i})" 
          ondragover="onDragOver(event)" 
          ondrop="onDrop(event, ${i})"
          ondragend="onDragEnd()">
        ${deleteBtn}
        <span class="mix-name">${escapeHtml(mix.name)}${djSuffix}</span>
        <button class="icon-btn" onclick="playFromQueue(${i})" title="Play Now">▶</button>
      </div>`;
  }).join('');
}

function updateQueueInfo() {
  const infoDiv = document.querySelector('.queue-info');
  if (!infoDiv || state.queue.length === 0) return;
  
  const totalDuration = calculateTotalDuration();
  const durationText = totalDuration ? ` · ${totalDuration}` : '';
  const playState = aud.paused ? 'Stopped' : 'Playing';
  
  infoDiv.textContent = state.currentQueueIndex >= 0 
    ? `${playState} ${state.currentQueueIndex + 1} of ${state.queue.length}${durationText}`
    : `${state.queue.length} mixes${durationText}`;
}

function onDragStart(e, index) {
  state.draggedIndex = index;
  e.currentTarget.classList.add('dragging');
}

function onDragOver(e) {
  e.preventDefault();
}

function onDrop(e, dropIndex) {
  e.preventDefault();
  if (state.draggedIndex === null || state.draggedIndex === dropIndex) return;
  
  const draggedItem = state.queue.splice(state.draggedIndex, 1)[0];
  state.queue.splice(dropIndex, 0, draggedItem);
  
  // Update currentQueueIndex to follow the currently playing item
  if (state.currentQueueIndex === state.draggedIndex) {
    state.currentQueueIndex = dropIndex;
  } else if (state.draggedIndex < state.currentQueueIndex && dropIndex >= state.currentQueueIndex) {
    state.currentQueueIndex--;
  } else if (state.draggedIndex > state.currentQueueIndex && dropIndex <= state.currentQueueIndex) {
    state.currentQueueIndex++;
  }
  
  saveQueue();
  displayQueue();
}

function onDragEnd() {
  state.draggedIndex = null;
  document.querySelectorAll('.queue-item').forEach(el => el.classList.remove('dragging'));
}

function clearQueue() {
  state.queue = [];
  state.currentQueueIndex = -1;
  saveQueue();
  displayQueue();
}

function shuffleQueue() {
  const currentMix = state.currentQueueIndex >= 0 ? state.queue[state.currentQueueIndex] : null;
  for (let i = state.queue.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [state.queue[i], state.queue[j]] = [state.queue[j], state.queue[i]];
  }
  if (currentMix) {
    state.currentQueueIndex = state.queue.findIndex(m => m.queueId === currentMix.queueId);
  }
  saveQueue();
  displayQueue();
}

function toggleLoop() {
  state.loopQueue = !state.loopQueue;
  storage.set('loopQueue', state.loopQueue);
  displayQueue();
}

function toggleStopAfter() {
  const current = storage.get('afterMixEnds', 'continue');
  storage.set('afterMixEnds', current === 'stop' ? 'continue' : 'stop');
  displayQueue();
}

function calculateTotalDuration() {
  let totalMinutes = 0;
  let hasDuration = false;
  state.queue.forEach(mix => {
    if (mix.duration && mix.duration !== '0:00:00') {
      const parts = mix.duration.split(':');
      totalMinutes += parseInt(parts[0]) * 60 + parseInt(parts[1]);
      hasDuration = true;
    }
  });
  if (!hasDuration) return '';
  const hours = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  return `${hours}:${mins.toString().padStart(2, '0')}:00`;
}

function skipNext() {
  if (enduranceProtection.blocked()) return;
  if (state.queue.length === 0) return;
  state.currentQueueIndex = (state.currentQueueIndex + 1) % state.queue.length;
  saveQueue();
  displayQueue();
}

function skipPrev() {
  if (enduranceProtection.blocked()) return;
  if (state.queue.length === 0) return;
  state.currentQueueIndex = (state.currentQueueIndex - 1 + state.queue.length) % state.queue.length;
  saveQueue();
  displayQueue();
}

async function playFromQueue(index, source) {
  if (enduranceProtection.blocked()) return;
  state.currentQueueIndex = index;
  saveQueue();
  await playMix(state.queue[index], source || 'queue');
}

function removeFromQueue(index) {
  state.queue.splice(index, 1);
  if (state.queue.length === 0) {
    state.currentQueueIndex = -1;
  } else if (index < state.currentQueueIndex) {
    state.currentQueueIndex--;
  } else if (index === state.currentQueueIndex) {
    if (state.currentQueueIndex >= state.queue.length) {
      state.currentQueueIndex = state.queue.length - 1;
    }
  }
  saveQueue();
  displayQueue();
}

function addToQueue(mixId) {
  const mix = state.currentMixes.find(m => getMixId(m) === mixId);
  if (mix) {
    beacon('queue-add', mixId);
    state.queue.push({ ...mix, queueId: generateQueueId() });
    saveQueue();
    displayQueue();
    if (typeof switchMiddleTab === 'function') switchMiddleTab('queue');
  }
}

function addAllToQueue() {
  state.displayedMixes.forEach(mix => {
    state.queue.push({ ...mix, queueId: generateQueueId() });
  });
  saveQueue();
  displayQueue();
  if (typeof switchMiddleTab === 'function') switchMiddleTab('queue');
}

// Keyboard shortcuts for queue navigation (Ctrl+Arrow works even in inputs)
document.addEventListener('keydown', function(e) {
  if (e.code === 'ArrowDown' && e.ctrlKey) {
    e.preventDefault();
    skipNext();
  } else if (e.code === 'ArrowUp' && e.ctrlKey) {
    e.preventDefault();
    skipPrev();
  }
});

displayQueue();
