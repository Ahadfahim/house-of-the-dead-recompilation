// Verify native analysis/decompilation on the toolkit JDK launcher, without game inputs.
// @category Toolkit
import ghidra.app.decompiler.DecompInterface;
import ghidra.app.decompiler.DecompileResults;
import ghidra.app.script.GhidraScript;
import ghidra.program.model.listing.Function;
import ghidra.program.model.listing.FunctionIterator;

public class ToolkitSmoke extends GhidraScript {
    @Override
    public void run() throws Exception {
        DecompInterface decompiler = new DecompInterface();
        try {
            if (!decompiler.openProgram(currentProgram)) {
                throw new Exception("Could not open imported program in decompiler");
            }
            FunctionIterator functions = currentProgram.getFunctionManager().getFunctions(true);
            int attempted = 0;
            while (functions.hasNext() && attempted++ < 10) {
                Function function = functions.next();
                DecompileResults result = decompiler.decompileFunction(function, 15, monitor);
                if (result.decompileCompleted() && result.getDecompiledFunction() != null) {
                    println("TOOLKIT_SMOKE_PASS: " + currentProgram.getName() + " / " + function.getName());
                    println(result.getDecompiledFunction().getC());
                    return;
                }
            }
            throw new Exception("No function decompiled successfully in native smoke test");
        } finally {
            decompiler.dispose();
        }
    }
}
