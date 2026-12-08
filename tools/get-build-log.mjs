// Tool: jenkins_get_build_log
// Кусок консольного лога билда: окно вокруг первого упавшего шага Cucumber + хвост лога.

import { jenkinsGetText, folderToPath } from '../jenkins-client.mjs';
import { STAND_FOLDERS } from './get-autotests-report.mjs';

const STEP_FRAME = /^\s*at ✽\./;

export default {
    name: 'jenkins_get_build_log',
    description:
        'Возвращает фрагмент консольного лога билда автотеста: окно вокруг первого упавшего шага Cucumber ' +
        '(стек-трейс) и хвост лога. Используй, когда в отчёте «Ошибка не найдена» или стоит ⚠ ' +
        '(причина подобрана эвристикой). Имя job бери из ссылки на билд: /job/<имя_job>/<номер>/.',
    inputSchema: {
        type: 'object',
        required: ['job'],
        properties: {
            stand: { type: 'string', enum: Object.keys(STAND_FOLDERS), default: 'Stable' },
            job: { type: 'string', description: 'Техническое имя job из URL, напр. contract_suspension_and_renewal' },
            build: { type: 'integer', description: 'Номер билда. По умолчанию последний' },
            before: { type: 'integer', default: 60, description: 'Строк до упавшего шага' },
            tail: { type: 'integer', default: 40, description: 'Строк с конца лога' },
        },
    },

    async handler({ stand = 'Stable', job, build, before = 60, tail = 40 }) {
        const folder = STAND_FOLDERS[stand];
        if (!folder) throw new Error(`Неизвестный стенд: ${stand}`);
        const path = `${folderToPath(folder)}/job/${encodeURIComponent(job)}/${build ?? 'lastBuild'}/consoleText`;
        const lines = (await jenkinsGetText(path)).split('\n');

        const step = lines.findIndex((l) => STEP_FRAME.test(l));
        const parts = [];
        if (step !== -1) {
            parts.push(`--- вокруг упавшего шага (строки ${Math.max(0, step - before) + 1}-${step + 3}) ---`);
            parts.push(...lines.slice(Math.max(0, step - before), step + 3));
        } else {
            parts.push('--- стек-трейс шага Cucumber в логе не найден ---');
        }
        parts.push(`--- хвост лога (последние ${tail} строк) ---`, ...lines.slice(-tail));
        return parts.join('\n');
    },
};