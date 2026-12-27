import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import RecordSelect from '../RecordSelect';
import type { ReviewApi } from '../types';
afterEach(cleanup);
it('offers later-page records by name and preserves a selected record during search', async () => {
  const batches = vi.fn().mockResolvedValueOnce({items:[{submissionId:'a',name:'First',project:{name:'Studio'},photographer:{name:'Alice'}}],nextAfter:7})
    .mockResolvedValueOnce({items:[{submissionId:'b',name:'Older batch',project:{name:'Studio'},photographer:{name:'Bob'}}],nextAfter:null});
  const change = vi.fn();
  render(<RecordSelect api={{batches} as unknown as ReviewApi} kind="batches" label="Submission" value="a" onChange={change}/>);
  await screen.findByRole('option',{name:'Older batch · Studio · Bob'});
  expect(batches.mock.calls[1][1]).toBe(7);
  fireEvent.change(screen.getByLabelText('Search submission'),{target:{value:'Older'}});
  expect(screen.getByRole('option',{name:'First · Studio · Alice'})).toBeTruthy();
  fireEvent.change(screen.getByLabelText('Submission'),{target:{value:'b'}});
  expect(change).toHaveBeenCalledWith('b');
});
it('shows a failed lookup and retries instead of silently displaying an empty list', async () => {
  const projects = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({items:[{id:'project',name:'Portraits'}],nextAfter:null});
  render(<RecordSelect api={{projects} as unknown as ReviewApi} kind="projects" label="Project" value="" onChange={vi.fn()}/>);
  fireEvent.click(await screen.findByRole('button',{name:'Retry project'}));
  await screen.findByRole('option',{name:'Portraits'});
  await waitFor(()=>expect(screen.queryByRole('alert')).toBeNull());
});
